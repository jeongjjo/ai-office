import type { AgentAdapter, AgentEvent, AgentRunInput, AgentStatus } from "../types.ts";

/** 테스트·데모용 가짜 에이전트. script가 "hang"이면 abort될 때까지 멈춘다. */
export class FakeAgent implements AgentAdapter {
  calls: AgentRunInput[] = [];
  status: AgentStatus = { state: "ok" };
  statusChecks = 0;
  constructor(
    public id: string,
    private script: (input: AgentRunInput, callIndex: number) => AgentEvent[] | "hang",
    private delayMs = 0,
  ) {}

  async checkStatus(): Promise<AgentStatus> {
    this.statusChecks++;
    return this.status;
  }

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const idx = this.calls.push(input) - 1;
    const out = this.script(input, idx);
    if (out === "hang") {
      await new Promise<void>((resolve) => {
        if (input.signal.aborted) resolve();
        input.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "error", message: "중단됨" };
      return;
    }
    for (const ev of out) {
      if (input.signal.aborted) {
        yield { type: "error", message: "중단됨" };
        return;
      }
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      yield ev;
    }
  }
}
