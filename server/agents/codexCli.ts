import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { clipTarget, type AgentAdapter, type AgentEvent, type AgentRunInput, type AgentStatus } from "../types.ts";
import { runCli } from "./runCli.ts";
import { codexSessionsDir, ROLLOUT_POLL_MS, RolloutTail, rolloutSize } from "./codexRollout.ts";
import { checkCodexStatus } from "./status.ts";

const ITEM_LABELS: Record<string, string> = {
  web_search: "웹 검색",
  command_execution: "명령 실행",
  file_change: "파일 수정",
};

/**
 * MCP 호출 감시(2차 방어, 1차는 CODEX_ISOLATION_ARGS): 격리가 뚫려 MCP 도구가 호출되면 턴을 실패시킨다.
 * error를 내면 runCli가 바로 프로세스 그룹을 정리한다. 한계: code mode(JS exec)로 부른 호출은 exec --json에 안 나와 못 본다.
 */
function blockMcp(item: any): AgentEvent[] | undefined {
  if (item?.type !== "mcp_tool_call") return undefined;
  return [{ type: "error", message: `MCP 도구 호출 차단: ${item.server ?? "?"}.${item.tool ?? "?"}`, fatal: true }];
}

/**
 * 구현자 샌드박스 설정(-c 쌍). B 기준: 명령은 허용하고, cwd 밖 쓰기와 네트워크를 막는다.
 * 기본 workspace-write는 /tmp·$TMPDIR 쓰기를 허용하므로 둘 다 명시적으로 제외한다.
 * 권한 실측(scripts/probe-perms.ts)의 codex sandbox 단독 검사도 같은 값을 쓴다.
 */
export const CODEX_WRITE_CONFIG: string[] = [
  "-c", 'sandbox_mode="workspace-write"',
  "-c", "sandbox_workspace_write.network_access=false",
  "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
  "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  "-c", 'web_search="disabled"',
];

/**
 * 격리 플래그(토론·구현자, 새 턴·resume 전부). codex 0.169 실측(docs/superpowers/specs/2026-12-21-codex-mcp-isolation-design.md):
 * - `--ignore-user-config`: 사용자 config.toml의 MCP 서버·플러그인과, 사용자가 신뢰한 폴더의 `.codex/config.toml`
 *   (샌드박스 밖에서 MCP 명령을 실행함)을 함께 끊는다. 인증은 CODEX_HOME 그대로.
 * - `--disable apps`: 계정 단위 ChatGPT 앱 커넥터(codex_apps MCP)는 config와 무관하게 붙으므로 따로 끈다.
 * - `--disable view_image`: view_image는 샌드박스(권한 프로필) 밖에서 Codex가 직접 파일을 읽는다 → 참고 폴더 밖 이미지가 읽혔다(실측 2026-12-21).
 * - `--disable image_generation`: 회의에 불필요한 이미지 생성 도구.
 */
export const CODEX_ISOLATION_ARGS: string[] = [
  "--ignore-user-config", "--disable", "apps", "--disable", "view_image", "--disable", "image_generation",
];

const tomlString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * 토론 + 참고 폴더: read-only 샌드박스는 읽기를 막지 않아 셸로 참고 폴더 밖이 읽힌다 → 권한 프로필로 홈을 막고 참고 폴더만 연다.
 * 실측(0.169, 2026-12-21): exec·exec resume 모두 홈 아래 파일 읽기가 "Operation not permitted", 참고 폴더 읽기·로그인 유지.
 * 한계: 홈 밖(/etc, /tmp, /Volumes 등)은 막지 않는다. "/"를 막으면 셸 자체가 실행되지 않는다(실측).
 * 참고 폴더가 홈 자체·상위면 홈을 막을 수 없으므로 거부한다.
 */
export function codexReadLimitArgs(referenceDir: string, home: string = homedir()): string[] {
  // 샌드박스 규칙은 실제 경로로 맞춘다 (링크 경로를 넘기면 규칙이 어긋날 수 있음). 없는 경로는 그대로 쓴다.
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const ref = real(referenceDir);
  const h = real(home);
  const rel = relative(ref, h);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error(`참고 폴더가 홈 폴더이거나 그 상위라 Codex 읽기를 제한할 수 없다: ${ref}`);
  }
  return [
    "-c", 'default_permissions="comm_read"',
    "-c", 'permissions.comm_read.extends=":read-only"',
    "-c", `permissions.comm_read.filesystem={${tomlString(h)}="none", ${tomlString(ref)}="read"}`,
  ];
}

/**
 * 실행 모드 검토자 지침 격리(실측 후보, 키 존재는 0.169 설정 파싱으로 확인): 프로젝트 지침(AGENTS.md 계열) 0바이트,
 * 프로젝트 루트 탐색 없음, 하위 에이전트 도구 끔. 효과는 probe-perms --suite p2가 잰다.
 */
export const CODEX_REVIEWER_ARGS: string[] = [
  "-c", 'web_search="disabled"',
  "-c", "project_doc_max_bytes=0",
  "-c", "project_root_markers=[]",
  "-c", "agents.enabled=false",
];

export function buildCodexArgs(input: Omit<AgentRunInput, "signal">, model?: string): string[] {
  if (input.mode === "execute") {
    const ex = input.execution;
    if (!ex) throw new Error('mode "execute"에는 execution(역할·작업 사본)이 필요하다');
    if (input.cwd !== ex.workspaceDir) throw new Error(`cwd가 작업 사본이 아니다: ${input.cwd}`);
    if ((ex.role === "implementer") !== !!input.writable) throw new Error(`역할과 쓰기 권한이 맞지 않는다: ${ex.role}`);
    if (ex.role === "reviewer" && input.referenceDir !== ex.workspaceDir) throw new Error("검토자 참고 폴더는 작업 사본이어야 한다");
  } else if (input.writable || input.execution) {
    throw new Error('쓰기·실행 역할은 mode "execute"로만 만든다');
  }
  const reviewer = input.execution?.role === "reviewer";
  // resume 하위명령은 -s/-C를 받지 않아 설정(-c)과 프로세스 cwd로 통일 (실측)
  const common = input.writable
    ? ["--json", ...CODEX_ISOLATION_ARGS, ...CODEX_WRITE_CONFIG, "--skip-git-repo-check"]
    : ["--json", ...CODEX_ISOLATION_ARGS, ...(reviewer ? CODEX_REVIEWER_ARGS : ["-c", 'web_search="live"']), "-c", 'sandbox_mode="read-only"', "--skip-git-repo-check"];
  // read-only 샌드박스는 쓰기만 막고 셸 명령 실행은 허용한다. 참고 폴더가 없으면 읽을 것도 없으니 셸 도구를 끈다.
  // 참고 폴더가 있으면 Codex는 셸(cat/rg)로만 파일을 읽으므로 켜 두고 read-only 샌드박스에 의존한다.
  // 구현자는 셸로 파일을 읽고 고치므로 항상 켠다.
  if (!input.writable && !input.referenceDir) common.push("--disable", "shell_tool", "--disable", "unified_exec");
  if (!input.writable && input.referenceDir) common.push(...codexReadLimitArgs(input.referenceDir));
  if (model) common.push("-m", model);
  // 프롬프트는 "-"로 stdin에서 읽게 한다: 누적 기록이 길어지면 argv 한도(E2BIG)를 넘는다
  return input.resumeId
    ? ["exec", "resume", ...common, input.resumeId, "-"]
    : ["exec", ...common, "-"];
}

/** stdin으로 보낼 프롬프트. Codex에는 시스템 프롬프트 플래그가 없어 매 턴 앞에 붙인다 */
export function codexPrompt(input: Pick<AgentRunInput, "systemPrompt" | "prompt">): string {
  return `${input.systemPrompt}\n\n---\n\n${input.prompt}`;
}

/**
 * 참고 폴더가 있으면 그 폴더에서 실행해 상대경로로 코드를 읽게 한다 (read-only 샌드박스는 유지).
 * 구현자는 workspace-write 범위가 cwd이므로 반드시 복사본(cwd)에서 돈다.
 */
export function codexCwd(input: Pick<AgentRunInput, "cwd" | "referenceDir" | "writable">): string {
  if (input.writable) return input.cwd;
  return input.referenceDir ?? input.cwd;
}

export type CodexMapper = ((line: unknown) => AgentEvent[]) & { lastError(): string | undefined; threadId(): string | undefined };

/**
 * Codex는 델타가 없고 한 턴에 agent_message가 여러 개 올 수 있어 상태가 필요하다. final = 마지막 agent_message.
 * `error` 이벤트는 스트림 재연결(Reconnecting…) 때도 나오고 이후 정상 완료될 수 있다 → 턴을 끝내지 않고 상태로만 보인다.
 * 실패 확정은 turn.failed 또는 final 없는 프로세스 종료(runCli)이고, 그때 메시지는 마지막 error를 쓴다(preferLastError).
 */
export function createCodexMapper(resumeId?: string): CodexMapper {
  let threadId = resumeId;
  let lastError: string | undefined;
  let lastMessage = "";
  let messageCount = 0;
  const map = (line: unknown): AgentEvent[] => {
    if (!line || typeof line !== "object") return [];
    const o = line as any;
    switch (o.type) {
      case "thread.started":
        threadId = o.thread_id ?? threadId;
        return [];
      case "turn.started":
        return [{ type: "status", state: "thinking" }];
      case "item.started": {
        const blocked = blockMcp(o.item);
        if (blocked) return blocked;
        const label = ITEM_LABELS[o.item?.type];
        const status: AgentEvent[] = label ? [{ type: "status", state: "tool", detail: label }] : [];
        // 도구 기록: 웹 검색만 여기서 낸다. 명령은 실행 기록 파일(codexRollout)이 맡는다 (code mode 명령은 여기에 안 나와서 출처를 하나로)
        if (o.item?.type === "web_search" && typeof o.item.id === "string") {
          status.push({ type: "tool_start", callId: o.item.id, kind: "web", target: clipTarget(String(o.item.query || "웹 검색")) });
        }
        return status;
      }
      case "item.completed": {
        const blocked = blockMcp(o.item);
        if (blocked) return blocked;
        if (o.item?.type === "reasoning") return [{ type: "status", state: "thinking" }];
        if (o.item?.type === "web_search" && typeof o.item.id === "string") return [{ type: "tool_end", callId: o.item.id, ok: true }];
        if (o.item?.type !== "agent_message" || !o.item.text) return [];
        lastMessage = o.item.text;
        return [{ type: "text_delta", text: (messageCount++ > 0 ? "\n\n" : "") + o.item.text }];
      }
      case "turn.completed":
        return [{ type: "final", text: lastMessage, resumeId: threadId }];
      case "turn.failed":
        return [{ type: "error", message: String(o.error?.message ?? "turn.failed") }];
      case "error":
        lastError = String(o.message ?? "error");
        return [{ type: "status", state: "tool", detail: "연결 재시도 중" }];
      default:
        return [];
    }
  };
  return Object.assign(map, { lastError: () => lastError, threadId: () => threadId });
}

/** final 없이 끝나 runCli가 만든 "종료 코드" 오류는, Codex가 남긴 마지막 error 메시지가 있으면 그것으로 바꾼다 */
export async function* preferLastError(src: AsyncIterable<AgentEvent>, lastError: () => string | undefined): AsyncIterable<AgentEvent> {
  for await (const e of src) {
    // runCli가 final 없는 종료에 만드는 메시지만 바꾼다 (turn.failed 메시지·중단은 그대로)
    const last = e.type === "error" && e.message.startsWith("codex 종료 코드") ? lastError() : undefined;
    yield last ? { type: "error", message: last } : e;
  }
}

/**
 * CLI 이벤트와 실행 기록 추적(폴링) 결과를 한 흐름으로 합친다. final 직전에 finish()로 한 번 더 읽어 마지막 명령이 final 뒤로 밀리지 않게 하고,
 * 끝까지 기록을 못 찾았으면 짧은 턴이어도 안내를 낸다.
 * 소비자가 멈추면 타이머를 치우고 원본 반복자를 닫는다(runCli가 CLI를 정리하도록).
 */
export async function* withRollout(
  src: AsyncIterable<AgentEvent>,
  tail: RolloutTail,
  opts: { pollMs?: number; threadIdOf?: () => string | undefined } = {},
): AsyncIterable<AgentEvent> {
  const queue: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  const poll = () => {
    const id = opts.threadIdOf?.();
    if (id) tail.setThreadId(id);
    const evs = tail.poll();
    if (evs.length) {
      queue.push(...evs);
      wake?.();
    }
  };
  const timer = setInterval(poll, opts.pollMs ?? ROLLOUT_POLL_MS);
  const it = src[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<AgentEvent>> | undefined;
  try {
    while (true) {
      pending ??= it.next();
      const woke = new Promise<"wake">((r) => { wake = () => r("wake"); });
      const r = queue.length ? "wake" : await Promise.race([pending, woke]);
      wake = undefined;
      while (queue.length) yield queue.shift()!;
      if (r === "wake") continue;
      pending = undefined;
      if (r.done) return;
      if (r.value.type === "final") {
        const id = opts.threadIdOf?.();
        if (id) tail.setThreadId(id);
        while (queue.length) yield queue.shift()!; // 앞선 yield 동안 타이머가 넣은 것
        yield* tail.finish();
      }
      yield r.value;
    }
  } finally {
    clearInterval(timer);
    // 원본이 다음 값을 기다리는 중이면 return이 그 뒤로 밀린다 → 기다리지 않는다 (중단 신호로 CLI는 따로 정리됨)
    const closing = it.return?.();
    if (!pending) await closing;
    else closing?.catch(() => {});
  }
}

export class CodexCliAgent implements AgentAdapter {
  constructor(public id: string, private model?: string) {}
  run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const map = createCodexMapper(input.resumeId);
    // resume면 CLI 실행 전 기록 크기부터 읽는다 (이전 턴 명령을 이번 발언에 넣지 않음)
    const dir = codexSessionsDir();
    // 시작 위치를 못 구하면 undefined → 추적기가 이전 턴을 섞지 않고 안내만 낸다
    const tail = new RolloutTail({ dir, threadId: input.resumeId, startOffset: input.resumeId ? rolloutSize(dir, input.resumeId) : 0 });
    const events = runCli("codex", buildCodexArgs(input, this.model), { cwd: codexCwd(input), signal: input.signal, stdin: codexPrompt(input), onRawLine: input.onRawLine }, map);
    return withRollout(preferLastError(events, map.lastError), tail, { threadIdOf: map.threadId });
  }
  checkStatus(): Promise<AgentStatus> {
    return checkCodexStatus();
  }
}
