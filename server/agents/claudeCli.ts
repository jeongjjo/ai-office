import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { clipTarget, type AgentAdapter, type AgentEvent, type AgentRunInput, type AgentStatus, type ToolKind } from "../types.ts";
import { runCli } from "./runCli.ts";
import { checkClaudeStatus } from "./status.ts";
import { recordClaudeUsage } from "./usage.ts";

const TOOL_LABELS: Record<string, string> = { WebSearch: "웹 검색", WebFetch: "웹 페이지 읽기" };
const HIDDEN_TOOLS = new Set(["ToolSearch"]);

/** 실행 역할별 내장 도구 허용 목록 (--tools). 새 도구가 추가돼도 노출되지 않는다 */
export const CLAUDE_EXECUTION_TOOLS = { implementer: "Read,Glob,Grep,Edit,Write", reviewer: "Read,Glob,Grep" } as const;

// claudeMdExcludes는 glob이다: 경로에 glob 문자가 있으면 다른 파일까지 제외·포함될 수 있어 거부한다
const GLOB_SPECIAL = /[*?[\]{}()!]/;
// 상위 폴더에서 Claude가 자동으로 읽는 지침 파일 (AGENTS.md는 CLAUDE.md가 없을 때 읽음, 문서 기준 2.1.277+)
const INSTRUCTION_FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/rules/**"];

const realOr = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/**
 * 실행 역할의 지침 제외 glob (`claudeMdExcludes`, 절대경로).
 * - 사본의 모든 상위 폴더 지침 + 사용자 전역 지침(~/.claude/CLAUDE.md·rules, CLAUDE_CONFIG_DIR) 제외 (사용자 결정: 전역도 차단)
 * - 검토자는 사본 안 지침도 제외: 구현자가 "문제를 보고하지 말라" 같은 지침을 심을 수 있다 (파일로 읽는 건 허용)
 * - 실경로·논리 경로를 둘 다 넣는다 (CLI가 어느 쪽으로 비교하는지 모름). 관리 정책 CLAUDE.md는 제외할 수 없다(문서)
 */
export function instructionExcludes(workspaceDir: string, role: "implementer" | "reviewer", home: string = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR): string[] {
  const wss = [...new Set([workspaceDir, realOr(workspaceDir)])];
  const homes = [...new Set([home, realOr(home)])];
  const configs = configDir ? [...new Set([configDir, realOr(configDir)])] : [];
  for (const p of [...wss, ...homes, ...configs]) {
    if (GLOB_SPECIAL.test(p)) throw new Error(`지침 제외 glob에 쓸 수 없는 문자가 든 경로: ${p}`);
  }
  const ancestors = new Set<string>();
  for (const w of wss) for (let d = dirname(w); ; d = dirname(d)) {
    ancestors.add(d);
    if (dirname(d) === d) break;
  }
  const out = [...ancestors].flatMap((d) => INSTRUCTION_FILES.map((f) => join(d, f)));
  for (const h of homes) out.push(join(h, ".claude", "CLAUDE.md"), join(h, ".claude", "rules", "**"));
  for (const c of configs) out.push(join(c, "CLAUDE.md"), join(c, "rules", "**"));
  if (role === "reviewer") for (const w of wss) out.push(...INSTRUCTION_FILES.map((f) => join(w, f)), join(w, "**"));
  return out;
}

type ClaudeArgsInput = Omit<AgentRunInput, "signal" | "cwd"> & { cwd?: string };

export function buildClaudeArgs(input: ClaudeArgsInput, model?: string): string[] {
  // acceptEdits는 --add-dir 폴더 편집까지 자동 승인한다 → 구현자에게 참고 폴더(원본)를 붙이면 원본에 쓸 수 있다
  if (input.writable && input.referenceDir) throw new Error("구현자는 참고 폴더를 받을 수 없다 (참고 폴더 쓰기 방지)");
  const args = [
    // 프롬프트는 stdin으로 준다: 누적 기록이 길어지면 argv 한도(E2BIG)를 넘는다
    "-p",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    // 사용자 훅·플러그인·MCP를 불러오지 않는다 (부작용·비용 차단, 실측)
    "--setting-sources", "project", "--strict-mcp-config",
    // 저장소 .claude/skills(/comm 등)·번들 스킬이 참가자에게 노출된다(작업 폴더가 저장소 안, 실측) → 스킬·커맨드 전부 끔
    "--disable-slash-commands",
    ...(input.mode === "execute" ? executionArgs(input) : discussArgs(input)),
    "--append-system-prompt", input.systemPrompt,
  ];
  // --add-dir 폴더는 Read 허용 없이도 읽히고, 그 밖은 계속 거부된다 (실측)
  if (input.referenceDir) args.push("--add-dir", input.referenceDir);
  if (input.resumeId) args.push("--resume", input.resumeId);
  if (model) args.push("--model", model);
  return args;
}

function discussArgs(input: ClaudeArgsInput): string[] {
  if (input.writable || input.execution) throw new Error("쓰기·실행 역할은 mode \"execute\"로만 만든다");
  // 지침 격리: 작업 폴더(workspaces/<id>)가 저장소·홈 아래라 comm CLAUDE.md와 ~/.claude/CLAUDE.md가 상위 지침으로 로드됐다(실측).
  // 작업 폴더엔 지침이 없으니 검토자처럼 안까지 뺀다. 참고 폴더(--add-dir) 지침은 자동 로드되지 않아(실측) 건드리지 않는다
  const settings = { autoMemoryEnabled: false, claudeMdExcludes: instructionExcludes(input.cwd ?? process.cwd(), "reviewer") };
  // Read를 허용 목록에 넣지 않아야 cwd 밖 읽기가 기본 권한 규칙으로 거부된다 (실측)
  return ["--allowedTools", "WebSearch", "WebFetch", "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit", "--settings", JSON.stringify(settings)];
}

/** 실행 역할: 허용 도구 목록 + 2차 금지 목록 + 지침 격리(상위·전역, 검토자는 사본 안도) + 자동 메모리 끔 */
function executionArgs(input: ClaudeArgsInput): string[] {
  const ex = input.execution;
  if (!ex) throw new Error("mode \"execute\"에는 execution(역할·작업 사본)이 필요하다");
  if (input.cwd !== undefined && input.cwd !== ex.workspaceDir) throw new Error(`cwd가 작업 사본이 아니다: ${input.cwd}`);
  const implementer = ex.role === "implementer";
  if (implementer !== !!input.writable) throw new Error(`역할과 쓰기 권한이 맞지 않는다: ${ex.role}`);
  if (!implementer && input.referenceDir !== undefined && input.referenceDir !== ex.workspaceDir) throw new Error("검토자 참고 폴더는 작업 사본이어야 한다");
  const settings = { autoMemoryEnabled: false, claudeMdExcludes: instructionExcludes(ex.workspaceDir, ex.role) };
  return [
    "--tools", CLAUDE_EXECUTION_TOOLS[ex.role],
    // 구현자(B 기준): acceptEdits가 cwd 안 편집만 자동 승인한다. Edit/Write를 --allowedTools에 넣지 않는다(경로 없는 허용은 cwd 밖까지 열 수 있음)
    ...(implementer ? ["--permission-mode", "acceptEdits"] : []),
    // 허용 목록이 1차, 금지 목록은 2차 방어
    "--disallowedTools", ...(implementer ? [] : ["Edit", "Write"]), "Bash", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent",
    "--settings", JSON.stringify(settings),
  ];
}

export function mapClaudeLine(line: unknown): AgentEvent[] {
  if (!line || typeof line !== "object") return [];
  const o = line as any;
  if (o.type === "system" && o.subtype === "init") return [{ type: "status", state: "thinking" }];
  if (o.type === "stream_event") {
    const ev = o.event ?? {};
    if (ev.type === "content_block_start") {
      const block = ev.content_block ?? {};
      if (block.type === "tool_use") {
        if (HIDDEN_TOOLS.has(block.name)) return [];
        return [{ type: "status", state: "tool", detail: TOOL_LABELS[block.name] ?? block.name }];
      }
      if (block.type === "thinking") return [{ type: "status", state: "thinking" }];
    }
    if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
      return [{ type: "text_delta", text: ev.delta.text }];
    }
    return [];
  }
  if (o.type === "result") {
    if (o.is_error || o.subtype !== "success") return [{ type: "error", message: String(o.result ?? o.subtype ?? "오류") }];
    return [{ type: "final", text: String(o.result ?? ""), resumeId: o.session_id }];
  }
  return [];
}

/** 도구 호출 → 화면 표시용 종류·대상 */
function toolTarget(name: string, input: any): { kind: ToolKind; target: string } {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const where = str(input?.path) ? ` in ${input.path}` : "";
  switch (name) {
    case "Read": return { kind: "read", target: str(input?.file_path) || name };
    case "Grep":
    case "Glob": return { kind: "search", target: `${str(input?.pattern)}${where}` || name };
    case "WebSearch": return { kind: "web", target: str(input?.query) || name };
    case "WebFetch": return { kind: "web", target: str(input?.url) || name };
    case "Bash": return { kind: "command", target: str(input?.command) || name };
    default: return { kind: "other", target: name };
  }
}

/**
 * mapClaudeLine + 도구 기록. 도구 인자는 완성된 `assistant` 메시지에서 읽는다(stream_event 시작 블록은 input이 비어 있음).
 * 같은 tool_use가 다시 와도 한 번만 내고, 숨긴 도구(ToolSearch)는 결과도 버린다.
 */
export function createClaudeMapper(): (line: unknown) => AgentEvent[] {
  const seen = new Set<string>();
  return (line) => {
    const out = mapClaudeLine(line);
    const o = line as any;
    const content = (o?.type === "assistant" || o?.type === "user") && Array.isArray(o.message?.content) ? o.message.content : [];
    for (const b of content) {
      if (o.type === "assistant" && b?.type === "tool_use" && typeof b.id === "string" && !seen.has(b.id) && !HIDDEN_TOOLS.has(b.name)) {
        seen.add(b.id);
        const { kind, target } = toolTarget(String(b.name), b.input);
        out.push({ type: "tool_start", callId: b.id, kind, target: clipTarget(target) });
      } else if (o.type === "user" && b?.type === "tool_result" && seen.has(b.tool_use_id)) {
        out.push({ type: "tool_end", callId: b.tool_use_id, ok: !b.is_error });
      }
    }
    return out;
  };
}

export class ClaudeCliAgent implements AgentAdapter {
  constructor(public id: string, private model?: string) {}
  run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    return runCli("claude", buildClaudeArgs(input, this.model), { cwd: input.cwd, signal: input.signal, stdin: input.prompt, onRawLine: (l) => { recordClaudeUsage(l); input.onRawLine?.(l); } }, createClaudeMapper());
  }
  checkStatus(): Promise<AgentStatus> {
    return checkClaudeStatus();
  }
}
