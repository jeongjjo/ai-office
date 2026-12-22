import { clipTarget, type AgentAdapter, type AgentEvent, type AgentRunInput, type AgentStatus, type ToolKind } from "../types.ts";
import { runCli } from "./runCli.ts";
import { checkClaudeStatus } from "./status.ts";
import { recordClaudeUsage } from "./usage.ts";

const TOOL_LABELS: Record<string, string> = { WebSearch: "웹 검색", WebFetch: "웹 페이지 읽기" };
const HIDDEN_TOOLS = new Set(["ToolSearch"]);

export function buildClaudeArgs(input: Omit<AgentRunInput, "signal" | "cwd">, model?: string): string[] {
  // acceptEdits는 --add-dir 폴더 편집까지 자동 승인한다 → 구현자에게 참고 폴더(원본)를 붙이면 원본에 쓸 수 있다
  if (input.writable && input.referenceDir) throw new Error("구현자는 참고 폴더를 받을 수 없다 (참고 폴더 쓰기 방지)");
  const args = [
    // 프롬프트는 stdin으로 준다: 누적 기록이 길어지면 argv 한도(E2BIG)를 넘는다
    "-p",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    // 사용자 훅·플러그인·MCP를 불러오지 않는다 (부작용·비용 차단, 실측)
    "--setting-sources", "project", "--strict-mcp-config",
    // Read를 허용 목록에 넣지 않아야 cwd 밖 읽기가 기본 권한 규칙으로 거부된다 (실측)
    ...(input.writable
      ? // 구현자(B 기준): acceptEdits가 cwd 안 편집만 자동 승인한다. 명령·네트워크·하위 에이전트(Bash 상속 가능)는 막는다.
        // Edit/Write를 --allowedTools에 넣지 않는다: 경로 없는 허용 규칙은 Read처럼 cwd 밖까지 열 수 있다
        ["--permission-mode", "acceptEdits",
         "--disallowedTools", "Bash", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent"]
      : input.noWeb
        ? // 검토자: 읽기 전용 + 웹 끔. 하위 에이전트(Task·Agent)도 막는다 (상위 금지 목록이 상속되는지 미실측)
          ["--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch", "Task", "Agent"]
        : ["--allowedTools", "WebSearch", "WebFetch",
           "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit"]),
    "--append-system-prompt", input.systemPrompt,
  ];
  // --add-dir 폴더는 Read 허용 없이도 읽히고, 그 밖은 계속 거부된다 (실측)
  if (input.referenceDir) args.push("--add-dir", input.referenceDir);
  if (input.resumeId) args.push("--resume", input.resumeId);
  if (model) args.push("--model", model);
  return args;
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
