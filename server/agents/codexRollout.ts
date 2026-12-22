import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clipTarget, type AgentEvent, type ToolKind } from "../types.ts";
import { recordCodexUsage } from "./usage.ts";

/**
 * Codex 실행 기록(rollout) 추적: code mode(JS `tools.exec_command`)로 돈 명령은 `exec --json`에 안 나와서(0.169 실측)
 * 세션 기록 `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<시각>-<threadId>.jsonl`에서 읽는다.
 * 내부 형식이라 버전이 바뀌면 깨질 수 있다 → 실패해도 턴은 계속하고 안내(tool_notice)만 낸다.
 */
export const ROLLOUT_POLL_MS = 1000;
export const ROLLOUT_FIND_TIMEOUT_MS = 30_000;
export const ROLLOUT_NOTICE = "Codex 실행 기록을 읽지 못해 명령 목록이 빠졌을 수 있음";

export function codexSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
}

export function findRollout(dir: string, threadId: string): string | undefined {
  try {
    const name = (readdirSync(dir, { recursive: true }) as string[]).find((n) => n.endsWith(`-${threadId}.jsonl`));
    return name ? join(dir, name) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * resume 턴 시작 전 기록 크기: 이전 턴 호출을 이번 발언에 넣지 않으려고 이 위치부터 읽는다.
 * 못 찾거나 못 읽으면 undefined (0으로 두면 나중에 파일을 찾았을 때 이전 턴 전체를 이번 발언에 넣는다)
 */
export function rolloutSize(dir: string, threadId: string): number | undefined {
  const file = findRollout(dir, threadId);
  try {
    return file ? statSync(file).size : undefined;
  } catch {
    return undefined;
  }
}

// JS 문자열 리터럴 (따옴표 3종, 이스케이프 포함). 템플릿 `${}`는 그대로 둔다
const LIT = String.raw`'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|` + "`(?:[^`\\\\]|\\\\.)*`";
const ESC: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
const unquote = (lit: string) => lit.slice(1, -1).replace(/\\(.)/gs, (_, c: string) => ESC[c] ?? c);

/** code mode JS에서 명령 문자열을 뽑는다: `{cmd:'…'}` 리터럴과 `for (const x of ['…', …])` 배열. 못 뽑으면 빈 목록 */
export function extractExecCommands(js: string): string[] {
  if (!js.includes("exec_command")) return [];
  const found: { at: number; cmd: string }[] = [];
  for (const m of js.matchAll(new RegExp(String.raw`\bcmd\s*:\s*(${LIT})`, "g"))) found.push({ at: m.index!, cmd: unquote(m[1]) });
  const forOf = new RegExp(String.raw`for\s*\(\s*(?:const|let|var)\s+\w+\s+of\s*\[((?:\s*(?:${LIT})\s*,?)*)\s*\]`, "g");
  for (const m of js.matchAll(forOf)) {
    for (const l of m[1].matchAll(new RegExp(LIT, "g"))) found.push({ at: m.index! + l.index!, cmd: unquote(l[0]) });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.cmd);
}

const outputText = (output: unknown): string =>
  typeof output === "string" ? output : Array.isArray(output) ? output.map((o: any) => (typeof o?.text === "string" ? o.text : "")).join("\n") : "";

/** 출력 청크 중 JSON 객체인 것의 숫자 exit_code (명령 출력 본문 속 문자열은 세지 않는다) */
function exitCodes(output: unknown): number[] {
  if (!Array.isArray(output)) return [];
  return output.flatMap((o: any) => {
    if (typeof o?.text !== "string" || !o.text.trimStart().startsWith("{")) return [];
    try {
      const v = JSON.parse(o.text);
      return typeof v?.exit_code === "number" ? [v.exit_code] : [];
    } catch {
      return [];
    }
  });
}

const parseArgs = (s: unknown): any => {
  try {
    return typeof s === "string" ? JSON.parse(s) : s ?? {};
  } catch {
    return {};
  }
};

const SHELL_FUNCTIONS = new Set(["exec_command", "shell", "shell_command"]);

/**
 * 기록 한 줄 → 도구 이벤트. 상태: 호출별 명령 수, code mode가 오래 걸려 넘긴 셀(`Script running with cell ID N`)과
 * 그 셀을 기다리는 `wait` 호출 → 원래 exec 호출로 이어 닫는다.
 */
export function createRolloutParser(): (rec: unknown) => AgentEvent[] {
  const counts = new Map<string, number>(); // 아직 안 닫힌 호출 → 명령 수
  const cells = new Map<string, string>(); // 셀 id → exec 호출 id
  const waits = new Map<string, string>(); // wait 호출 id → exec 호출 id
  const start = (callId: string, items: { kind: ToolKind; target: string }[]): AgentEvent[] => {
    counts.set(callId, items.length);
    return items.map((t, i) => ({ type: "tool_start", callId: `${callId}#${i}`, kind: t.kind, target: clipTarget(t.target) }));
  };
  return (rec) => {
    const r = rec as any;
    if (r?.type !== "response_item" || !r.payload || typeof r.payload.call_id !== "string") return [];
    const p = r.payload;
    const id: string = p.call_id;
    switch (p.type) {
      case "custom_tool_call": {
        if (p.name !== "exec") return start(id, [{ kind: "other", target: String(p.name) }]);
        const js = String(p.input ?? "").trim();
        const cmds = extractExecCommands(js);
        if (cmds.length) return start(id, cmds.map((target) => ({ kind: "command" as const, target })));
        return start(id, [{ kind: js.includes("exec_command") ? "command" : "other", target: js }]);
      }
      case "function_call": {
        const args = parseArgs(p.arguments);
        if (p.name === "wait") {
          const owner = cells.get(String(args.cell_id));
          if (owner) waits.set(id, owner);
          return [];
        }
        if (SHELL_FUNCTIONS.has(p.name)) {
          const c = args.cmd ?? args.command;
          return start(id, [{ kind: "command", target: Array.isArray(c) ? c.join(" ") : String(c ?? p.name) }]);
        }
        return start(id, [{ kind: "other", target: String(p.name) }]);
      }
      case "local_shell_call": {
        const c = p.action?.command;
        return start(id, [{ kind: "command", target: Array.isArray(c) ? c.join(" ") : String(c ?? "local_shell") }]);
      }
      case "custom_tool_call_output":
      case "function_call_output": {
        const owner = waits.get(id) ?? id;
        const n = counts.get(owner);
        if (n === undefined) return [];
        const text = outputText(p.output);
        const running = /^Script running with cell ID (\S+)/.exec(text);
        if (running) {
          cells.set(running[1], owner);
          return [];
        }
        counts.delete(owner);
        // 명령 수와 종료 코드 수가 같을 때만 순서대로 짝짓는다. 아니면 결과 미확인(ok 없음):
        // 출력만 넘긴 호출은 명령이 실패해도 스크립트는 "Script completed"라 성공으로 오인하게 된다
        const codes = exitCodes(p.output);
        return Array.from({ length: n }, (_, i): AgentEvent =>
          codes.length === n
            ? { type: "tool_end", callId: `${owner}#${i}`, ok: codes[i] === 0, exitCode: codes[i] }
            : { type: "tool_end", callId: `${owner}#${i}` });
      }
      default:
        return [];
    }
  };
}

/**
 * 기록 파일을 오프셋부터 따라 읽는다(동기, 폴링마다 호출). 완성된 줄만 파싱하고 반 줄은 다음 폴링으로 넘긴다.
 * 파일을 30초 넘게 못 찾거나 읽기 오류면 안내를 한 번 내고 멈춘다.
 */
export class RolloutTail {
  failed = false;
  private file?: string;
  private offset: number | undefined;
  private rest: Buffer = Buffer.alloc(0);
  private since?: number;
  private threadId?: string;
  private readonly parse = createRolloutParser();
  private readonly now: () => number;

  /** startOffset undefined = resume 시작 위치를 모름 → 이전 턴을 섞지 않도록 읽지 않고 안내만 한다 */
  constructor(private opts: { dir: string; threadId?: string; startOffset: number | undefined; now?: () => number }) {
    this.now = opts.now ?? Date.now;
    this.offset = opts.startOffset;
    if (opts.threadId) this.setThreadId(opts.threadId);
  }

  setThreadId(id: string) {
    if (this.threadId) return;
    this.threadId = id;
    this.since = this.now();
  }

  poll(): AgentEvent[] {
    return this.read(false);
  }

  /** 턴 끝(final 직전) 마지막 읽기: 이때까지 기록 파일을 못 찾았으면 30초 전이라도 안내한다 */
  finish(): AgentEvent[] {
    return this.read(true);
  }

  private read(final: boolean): AgentEvent[] {
    if (this.failed) return [];
    if (this.offset === undefined) return this.fail();
    if (!this.threadId) return final ? this.fail() : [];
    try {
      if (!this.file) {
        this.file = findRollout(this.opts.dir, this.threadId);
        if (!this.file) return final || this.now() - this.since! > ROLLOUT_FIND_TIMEOUT_MS ? this.fail() : [];
      }
      const fd = openSync(this.file, "r");
      let chunk: Buffer;
      try {
        const size = fstatSync(fd).size;
        if (size <= this.offset) return [];
        chunk = Buffer.alloc(size - this.offset);
        const n = readSync(fd, chunk, 0, chunk.length, this.offset);
        chunk = chunk.subarray(0, n);
        this.offset += n;
      } finally {
        closeSync(fd);
      }
      const buf = Buffer.concat([this.rest, chunk]);
      const end = buf.lastIndexOf(0x0a);
      // 개행 단위로 자른다: 바이트 경계에서 잘린 한글이 깨지지 않는다
      this.rest = end < 0 ? buf : buf.subarray(end + 1);
      if (end < 0) return [];
      return buf.subarray(0, end).toString("utf8").split("\n").flatMap((line) => {
        if (!line.trim()) return [];
        try {
          const rec = JSON.parse(line);
          recordCodexUsage(rec); // 남은 한도는 exec --json에 없고 실행 기록에만 있다
          return this.parse(rec);
        } catch {
          return [];
        }
      });
    } catch {
      return this.fail();
    }
  }

  private fail(): AgentEvent[] {
    this.failed = true;
    return [{ type: "tool_notice", message: ROLLOUT_NOTICE }];
  }
}
