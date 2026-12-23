import type { AgentAdapter, AgentEvent, AgentRunInput, SessionEvent } from "../types.ts";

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
  let iter: AsyncIterator<AgentEvent> | undefined;
  const stopped = (): TurnResult => (signal.aborted ? { kind: "aborted" } : { kind: "timeout" });
  let hung = false;
  try {
    // input()이 던지면(정책 거부) CLI는 뜨지 않는다 → try 안에서 만들어 타이머·리스너 정리를 거친다
    iter = adapter.run(o.input(turn.signal))[Symbol.asyncIterator]();
    for (;;) {
      const next = await iter.next();
      if (next.done) break;
      // 중지·타임아웃 뒤엔 어댑터가 끝날 때까지(상한 STOP_DRAIN_MS) 흘려보낸 뒤 돌려준다: CLI가 실제로 종료(SIGTERM→KILL)된 뒤라야
      // 호출자의 사본 고정이 그 몇 초 사이 쓰기와 겹쳐 거짓 "변조"로 보이지 않는다
      if (signal.aborted || timedOut) {
        hung = !(await drain(iter));
        return stopped();
      }
      const ev = next.value;
      if (ev.type === "status") emit({ type: "status", slotId, state: ev.state, ...(ev.detail ? { detail: ev.detail } : {}) });
      else if (ev.type === "tool_start" || ev.type === "tool_end" || ev.type === "tool_notice") emit({ ...ev, slotId });
      else if (ev.type === "text_delta") emit({ type: "text_delta", slotId, text: ev.text });
      else if (ev.type === "final") return { kind: "ok", text: ev.text, resumeId: ev.resumeId };
      else if (ev.type === "error") return { kind: "error", message: ev.message, ...(ev.fatal ? { fatal: true as const } : {}) };
    }
    if (signal.aborted || timedOut) return stopped();
    return { kind: "error", message: "응답 없이 종료됨" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
    // 끝까지 간 반복자엔 무해하고, 중간에 멈춘 반복자는 정리(CLI 종료)를 돈다. 드레인 상한을 넘긴 경우엔 대기 중인 next 뒤로 밀려 기다리지 않는다
    if (hung) void iter?.return?.(undefined);
    else await iter?.return?.(undefined);
  }
}

/** 중지 뒤 CLI 종료 대기 상한 (KILL 유예 3초 + 여유). 넘기면 어댑터를 버리고 돌려준다 */
export const STOP_DRAIN_MS = 5_000;

/** 어댑터가 끝날 때까지 이벤트를 버린다. 상한 안에 끝나면 true */
async function drain(iter: AsyncIterator<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"late">((r) => (timer = setTimeout(() => r("late"), STOP_DRAIN_MS)));
  try {
    for (;;) {
      const r = await Promise.race([iter.next(), deadline]);
      if (r === "late") return false;
      if (r.done) return true;
    }
  } finally {
    clearTimeout(timer);
  }
}
