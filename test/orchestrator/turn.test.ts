import { describe, expect, it, vi } from "vitest";
import { runTurn, STOP_DRAIN_MS } from "../../server/orchestrator/turn.ts";
import type { AgentAdapter, AgentEvent, AgentRunInput } from "../../server/types.ts";

/** abort 뒤 프로세스 종료에 시간이 걸리는 어댑터 (CLI SIGTERM→종료 흉내) */
function slowExit(state: { exited: boolean }): AgentAdapter {
  return {
    id: "slow",
    checkStatus: async () => ({ state: "ok" }),
    async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
      yield { type: "status", state: "thinking" };
      await new Promise<void>((r) => input.signal.addEventListener("abort", () => r(), { once: true }));
      yield { type: "text_delta", text: "늦은 출력" };
      await new Promise((r) => setTimeout(r, 30));
      state.exited = true;
      yield { type: "error", message: "중단됨" };
    },
  };
}

const base = { agentId: "slow", slotId: "s", input: (signal: AbortSignal) => ({ signal }) as unknown as AgentRunInput };

describe("runTurn 중지·타임아웃", () => {
  it("중지는 어댑터가 끝난 뒤에 돌려준다 (사본 고정이 늦은 쓰기와 겹치지 않게)", async () => {
    const state = { exited: false };
    const ctl = new AbortController();
    const events: string[] = [];
    const p = runTurn({ ...base, adapter: slowExit(state), signal: ctl.signal, timeoutMs: 10_000, emit: (e) => events.push(e.type) });
    setTimeout(() => ctl.abort(), 10);
    expect(await p).toEqual({ kind: "aborted" });
    expect(state.exited).toBe(true);
    expect(events).not.toContain("text_delta");
  });

  it("타임아웃도 어댑터가 끝난 뒤에 돌려준다", async () => {
    const state = { exited: false };
    const r = await runTurn({ ...base, adapter: slowExit(state), signal: new AbortController().signal, timeoutMs: 10, emit: () => {} });
    expect(r).toEqual({ kind: "timeout" });
    expect(state.exited).toBe(true);
  });

  it("중지 뒤에도 안 끝나는 어댑터는 상한 뒤 버리고 돌려준다", async () => {
    vi.useFakeTimers();
    try {
      const stuck: AgentAdapter = {
        id: "stuck",
        checkStatus: async () => ({ state: "ok" }),
        async *run(): AsyncIterable<AgentEvent> {
          yield { type: "status", state: "thinking" };
          yield { type: "text_delta", text: "x" };
          await new Promise(() => {}); // 중지 신호를 무시
        },
      };
      const ctl = new AbortController();
      ctl.abort();
      let done = false;
      const p = runTurn({ ...base, adapter: stuck, signal: ctl.signal, timeoutMs: 10_000, emit: () => {} }).then((r) => ((done = true), r));
      await vi.advanceTimersByTimeAsync(STOP_DRAIN_MS - 100);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(await p).toEqual({ kind: "aborted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["stop", "timeout"] as const)("다음 이벤트를 기다리는 중 %s가 와도 상한 뒤 돌려준다 (abort 무시 어댑터)", async (how) => {
    vi.useFakeTimers();
    try {
      const silent: AgentAdapter = {
        id: "silent",
        checkStatus: async () => ({ state: "ok" }),
        async *run(): AsyncIterable<AgentEvent> {
          yield { type: "status", state: "thinking" };
          await new Promise(() => {}); // 이벤트도 없고 abort도 무시
        },
      };
      const ctl = new AbortController();
      let done = false;
      const p = runTurn({ ...base, adapter: silent, signal: ctl.signal, timeoutMs: how === "timeout" ? 1000 : 60_000, emit: () => {} }).then((r) => ((done = true), r));
      await vi.advanceTimersByTimeAsync(1000); // 첫 이벤트 뒤 대기 중: 타임아웃은 여기서 발동
      if (how === "stop") ctl.abort();
      await vi.advanceTimersByTimeAsync(STOP_DRAIN_MS - 100);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(await p).toEqual({ kind: how === "stop" ? "aborted" : "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});
