import type { AgentAdapter, AgentRunInput, SessionEvent } from "../types.ts";

export type TurnResult =
  | { kind: "ok"; text: string; resumeId?: string }
  | { kind: "error"; message: string; fatal?: true }
  | { kind: "timeout" }
  | { kind: "aborted" };

/**
 * 발언 한 번: 턴 타임아웃·부모 abort를 묶고, 어댑터 이벤트(상태·도구·델타)를 슬롯 이벤트로 전달한다.
 * input은 턴 signal을 받아 만든다(실행 모드는 정책 함수가 signal까지 넣은 입력을 만든다). 여기서 던지면 CLI는 뜨지 않는다.
 */
export async function runTurn(o: {
  adapter: AgentAdapter | undefined;
  agentId: string;
  slotId: string;
  input: (signal: AbortSignal) => AgentRunInput;
  signal: AbortSignal;
  timeoutMs: number;
  emit: (e: SessionEvent) => void;
}): Promise<TurnResult> {
  const { adapter, slotId, signal, emit } = o;
  if (!adapter) return { kind: "error", message: `어댑터 없음: ${o.agentId}` };
  const turn = new AbortController();
  let timedOut = false;
  const onParentAbort = () => turn.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    turn.abort();
  }, o.timeoutMs);
  try {
    for await (const ev of adapter.run(o.input(turn.signal))) {
      if (signal.aborted) return { kind: "aborted" };
      if (timedOut) return { kind: "timeout" };
      if (ev.type === "status") emit({ type: "status", slotId, state: ev.state, ...(ev.detail ? { detail: ev.detail } : {}) });
      else if (ev.type === "tool_start" || ev.type === "tool_end" || ev.type === "tool_notice") emit({ ...ev, slotId });
      else if (ev.type === "text_delta") emit({ type: "text_delta", slotId, text: ev.text });
      else if (ev.type === "final") return { kind: "ok", text: ev.text, resumeId: ev.resumeId };
      else if (ev.type === "error") return { kind: "error", message: ev.message, ...(ev.fatal ? { fatal: true as const } : {}) };
    }
    if (signal.aborted) return { kind: "aborted" };
    if (timedOut) return { kind: "timeout" };
    return { kind: "error", message: "응답 없이 종료됨" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}
