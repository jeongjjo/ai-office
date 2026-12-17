import type { AgentAdapter, AgentEvent, AgentRunInput } from "../types.ts";
import { runCli } from "./runCli.ts";

const ITEM_LABELS: Record<string, string> = {
  web_search: "웹 검색",
  command_execution: "명령 실행",
  file_change: "파일 수정",
  mcp_tool_call: "도구 호출",
};

export function buildCodexArgs(input: Omit<AgentRunInput, "signal">, model?: string): string[] {
  // resume 하위명령은 -s/-C를 받지 않아 설정(-c)과 프로세스 cwd로 통일 (실측)
  const common = ["--json", "-c", 'web_search="live"', "-c", 'sandbox_mode="read-only"', "--skip-git-repo-check"];
  // read-only 샌드박스는 쓰기만 막고 셸 명령 실행은 허용한다. 참고 폴더가 없으면 읽을 것도 없으니 셸 도구를 끈다.
  // 참고 폴더가 있으면 Codex는 셸(cat/rg)로만 파일을 읽으므로 켜 두고 read-only 샌드박스에 의존한다.
  if (!input.referenceDir) common.push("--disable", "shell_tool", "--disable", "unified_exec");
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

/** 참고 폴더가 있으면 그 폴더에서 실행해 상대경로로 코드를 읽게 한다 (read-only 샌드박스는 유지) */
export function codexCwd(input: Pick<AgentRunInput, "cwd" | "referenceDir">): string {
  return input.referenceDir ?? input.cwd;
}

/** Codex는 델타가 없고 한 턴에 agent_message가 여러 개 올 수 있어 상태가 필요하다. final = 마지막 agent_message. */
export function createCodexMapper(resumeId?: string): (line: unknown) => AgentEvent[] {
  let threadId = resumeId;
  let lastMessage = "";
  let messageCount = 0;
  return (line) => {
    if (!line || typeof line !== "object") return [];
    const o = line as any;
    switch (o.type) {
      case "thread.started":
        threadId = o.thread_id ?? threadId;
        return [];
      case "turn.started":
        return [{ type: "status", state: "thinking" }];
      case "item.started": {
        const label = ITEM_LABELS[o.item?.type];
        return label ? [{ type: "status", state: "tool", detail: label }] : [];
      }
      case "item.completed": {
        if (o.item?.type === "reasoning") return [{ type: "status", state: "thinking" }];
        if (o.item?.type !== "agent_message" || !o.item.text) return [];
        lastMessage = o.item.text;
        return [{ type: "text_delta", text: (messageCount++ > 0 ? "\n\n" : "") + o.item.text }];
      }
      case "turn.completed":
        return [{ type: "final", text: lastMessage, resumeId: threadId }];
      case "turn.failed":
        return [{ type: "error", message: String(o.error?.message ?? "turn.failed") }];
      case "error":
        return [{ type: "error", message: String(o.message ?? "error") }];
      default:
        return [];
    }
  };
}

export class CodexCliAgent implements AgentAdapter {
  constructor(public id: string, private model?: string) {}
  run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    return runCli("codex", buildCodexArgs(input, this.model), { cwd: codexCwd(input), signal: input.signal, stdin: codexPrompt(input) }, createCodexMapper(input.resumeId));
  }
}
