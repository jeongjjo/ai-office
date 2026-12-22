import { describe, expect, it } from "vitest";
import { runSession, type RunSessionOptions } from "../../server/orchestrator/runSession.ts";
import { planRetry } from "../../server/orchestrator/retry.ts";
import { restoreHistory } from "../../server/orchestrator/history.ts";
import { INDEPENDENT_NOTICE, isConsensusPrompt, isSummaryPrompt } from "../../server/orchestrator/prompts.ts";
import type { AgentAdapter, AgentEvent, AgentRunInput, AgentStatus, Participant, SessionEvent } from "../../server/types.ts";

const P = (slotId: string, agentId: string, role: Participant["role"]): Participant => ({ slotId, agentId, role, label: slotId.toUpperCase() });

/** 동시 실행 수를 재는 가짜 어댑터. script가 "fail"이면 오류, 아니면 delayMs 뒤 텍스트로 끝낸다 */
class Tracked implements AgentAdapter {
  calls: AgentRunInput[] = [];
  constructor(
    public id: string,
    private tracker: { active: number; max: number },
    private script: (input: AgentRunInput, n: number) => string | "fail",
    private delayMs = 10,
  ) {}
  async checkStatus(): Promise<AgentStatus> {
    return { state: "ok" };
  }
  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const n = this.calls.push(input) - 1;
    const out = this.script(input, n);
    this.tracker.active++;
    this.tracker.max = Math.max(this.tracker.max, this.tracker.active);
    try {
      await new Promise((r) => setTimeout(r, out === "fail" ? 1 : this.delayMs));
      if (input.signal.aborted) {
        yield { type: "error", message: "중단됨" };
        return;
      }
      if (out === "fail") {
        yield { type: "error", message: "끊김" };
        return;
      }
      yield { type: "text_delta", text: out };
      yield { type: "final", text: out, resumeId: `${this.id}-r${n}` };
    } finally {
      this.tracker.active--;
    }
  }
}

function setup(adapters: Record<string, AgentAdapter>, participants: Participant[], extra: Partial<RunSessionOptions> = {}) {
  const events: SessionEvent[] = [];
  const ac = new AbortController();
  const promise = runSession({
    topic: "주제", participants, rounds: 2, adapters, workspaceDir: "/tmp/ws", independentFirst: true,
    signal: ac.signal, emit: (e) => events.push(e), turnTimeoutMs: 1000, ...extra,
  });
  return { events, ac, promise };
}

const text = (id: string) => (i: AgentRunInput, n: number) => (isSummaryPrompt(i.prompt) ? `${id}-결론` : `${id}발언${n}`);

describe("독립 1라운드", () => {
  it("1라운드 프롬프트엔 상대 발언이 없고, 둘이 동시에 돈다. 2라운드엔 상대 1라운드 발언이 모두 간다", async () => {
    const t = { active: 0, max: 0 };
    const a = new Tracked("a", t, text("A"));
    const b = new Tracked("b", t, text("B"));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")]);
    expect((await promise).status).toBe("done");
    expect(t.max).toBe(2);
    expect(events[0]).toMatchObject({ type: "session_start", independentFirst: true });
    expect(a.calls[0].prompt).toContain(INDEPENDENT_NOTICE);
    expect(b.calls[0].prompt).toContain(INDEPENDENT_NOTICE);
    expect(b.calls[0].prompt).not.toContain("A발언0");
    expect(a.calls[0].prompt).not.toContain("B발언0");
    // 2라운드: 첫 발언자(A)도 B의 1라운드를 받는다
    expect(a.calls[1].prompt).toContain("B발언0");
    expect(a.calls[1].prompt).not.toContain("A발언0");
    expect(b.calls[1].prompt).toContain("A발언0");
    expect(b.calls[1].prompt).toContain("A발언1");
  });

  it("3명·상한 2: 동시 실행 2를 넘지 않는다. 상한 1이면 하나씩이어도 독립", async () => {
    for (const maxParallel of [2, 1]) {
      const t = { active: 0, max: 0 };
      const ads = { a: new Tracked("a", t, text("A")), b: new Tracked("b", t, text("B")), c: new Tracked("c", t, text("C")) };
      const { promise } = setup(ads, [P("s1", "a", "proposer"), P("s2", "b", "critic"), P("s3", "c", "free")], { rounds: 1, maxParallel });
      expect((await promise).status).toBe("done");
      expect(t.max).toBe(maxParallel);
      expect(ads.c.calls[0].prompt).not.toMatch(/[AB]발언/);
      expect(ads.b.calls[0].prompt).not.toMatch(/A발언/);
    }
  });

  it("B가 끝나고 A가 실패 → failed, B 발언은 저장되고 재시도는 A만 돈다(재시도 프롬프트에도 B 발언 없음)", async () => {
    const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
    const t = { active: 0, max: 0 };
    const a = new Tracked("a", t, () => "fail");
    const b = new Tracked("b", t, text("B"), 30);
    const first = setup({ a, b }, ps);
    expect((await first.promise).status).toBe("failed");
    const ended = first.events.filter((e) => e.type === "turn_end");
    expect(ended).toEqual([{ type: "turn_end", slotId: "s2", round: 1, text: "B발언0" }]);

    const plan = planRetry(first.events, ps);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.from).toEqual({ round: 1, index: 0, agreed: 0, pending: ["s1"] });

    const a2 = new Tracked("a", t, text("A"));
    const b2 = new Tracked("b", t, text("B"));
    const retry = setup({ a: a2, b: b2 }, ps, {
      rounds: plan.rounds, retry: { plan, mode: "resume", history: restoreHistory(first.events, ps), resumeIds: { s2: "b-r0" } },
    });
    expect((await retry.promise).status).toBe("done");
    const starts = retry.events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && `${e.slotId}:${e.round}`);
    expect(starts).toEqual(["s1:1", "s1:2", "s2:2"]);
    expect(a2.calls[0].prompt).not.toContain("B발언0");
    expect(a2.calls[0].prompt).toContain(INDEPENDENT_NOTICE);
    // 2라운드: A는 B의 1라운드를, B(resume)는 A의 1·2라운드를 받는다
    expect(a2.calls[1].prompt).toContain("B발언0");
    expect(b2.calls[0].prompt).toContain("A발언0");
    expect(b2.calls[0].prompt).toContain("A발언1");
  });

  it("2라운드에서 실패 후 재시도: 복원된 기록으로도 상대 1라운드 발언을 받는다", async () => {
    const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
    const t = { active: 0, max: 0 };
    // B가 먼저 끝나도록(완료 순서 B, A) A를 느리게, 2라운드 A에서 실패 (resume 폴백까지 2회)
    const a = new Tracked("a", t, (_i, n) => (n >= 1 ? "fail" : `A발언${n}`), 30);
    const b = new Tracked("b", t, text("B"), 1);
    const first = setup({ a, b }, ps, { rounds: 3 });
    expect((await first.promise).status).toBe("failed");
    const plan = planRetry(first.events, ps);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.from).toEqual({ round: 2, index: 0, agreed: 0 });
    const a2 = new Tracked("a", t, text("A"));
    const b2 = new Tracked("b", t, text("B"));
    const retry = setup({ a: a2, b: b2 }, ps, {
      rounds: plan.rounds, retry: { plan, mode: "resume", history: restoreHistory(first.events, ps), resumeIds: {} },
    });
    expect((await retry.promise).status).toBe("done");
    // resumeId가 없으니 전체 기록 폴백 → A·B 1라운드 둘 다 포함, 독립 라운드는 참가자 순서로
    const p = a2.calls[0].prompt;
    expect(p.indexOf("A발언0")).toBeGreaterThan(-1);
    expect(p.indexOf("A발언0")).toBeLessThan(p.indexOf("B발언0"));
  });

  it("합의 모드: 1라운드엔 합의 표시를 요구·판정하지 않는다", async () => {
    const t = { active: 0, max: 0 };
    const a = new Tracked("a", t, (i, n) => (isSummaryPrompt(i.prompt) ? "결론" : `A${n}\n[합의: 예]`));
    const b = new Tracked("b", t, (i, n) => (isSummaryPrompt(i.prompt) ? "결론" : `B${n}\n[합의: 예]`));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { untilConsensus: true, rounds: 10 });
    expect((await promise).status).toBe("done");
    expect(isConsensusPrompt(a.calls[0].prompt)).toBe(false);
    expect(isConsensusPrompt(a.calls[1].prompt)).toBe(true);
    const r1 = events.filter((e) => e.type === "turn_end" && e.round === 1);
    expect(r1.every((e) => e.type === "turn_end" && !e.agreement)).toBe(true);
    expect(events.find((e) => e.type === "rounds_end")).toEqual({ type: "rounds_end", reason: "consensus", round: 2 });
  });

  it("발언 없이 끝난 독립 세션의 후속 질문(1라운드부터)은 순차로 돌고 전원이 질문을 받는다. 그 구간 재시도도 같다", async () => {
    const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
    const t = { active: 0, max: 0 };
    const stopped: SessionEvent[] = [
      { type: "session_start", topic: "주제", participants: ps, rounds: 2, independentFirst: true },
      { type: "turn_start", slotId: "s1", agentId: "a", round: 1, role: "proposer" },
      { type: "turn_start", slotId: "s2", agentId: "b", round: 1, role: "critic" },
      { type: "session_end", status: "stopped" },
    ];
    const history = restoreHistory(stopped, ps);
    expect(history.nextRound).toBe(1);

    const a = new Tracked("a", t, text("A"));
    const b = new Tracked("b", t, text("B"));
    const fu = setup({ a, b }, ps, { rounds: 1, resume: { question: "후속Q", history, resumeIds: {} } });
    expect((await fu.promise).status).toBe("done");
    expect(a.calls[0].prompt).toContain("후속Q");
    expect(b.calls[0].prompt).toContain("후속Q");
    expect(b.calls[0].prompt).toContain("A발언0"); // 순차: 뒤 발언자는 앞 발언을 본다
    expect(a.calls[0].prompt).not.toContain(INDEPENDENT_NOTICE);

    // 같은 후속 구간이 B에서 실패 → 재시도: B가 질문과 A 발언을 받는다
    const failed: SessionEvent[] = [
      ...stopped,
      { type: "followup_start", question: "후속Q", rounds: 2, startRound: 1 },
      { type: "turn_start", slotId: "s1", agentId: "a", round: 1, role: "proposer" },
      { type: "turn_end", slotId: "s1", round: 1, text: "A후속발언" },
      { type: "error", slotId: "s2", message: "끊김" },
      { type: "session_end", status: "failed" },
    ];
    const plan = planRetry(failed, ps);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.independent).toBeUndefined();
    expect(plan.from).toEqual({ round: 1, index: 1, agreed: 0 });
    const a2 = new Tracked("a", t, text("A"));
    const b2 = new Tracked("b", t, text("B"));
    const retry = setup({ a: a2, b: b2 }, ps, { rounds: plan.rounds, retry: { plan, mode: "resume", history: restoreHistory(failed, ps), resumeIds: { s1: "a-r" } } });
    expect((await retry.promise).status).toBe("done");
    expect(b2.calls[0].prompt).toContain("후속Q");
    expect(b2.calls[0].prompt).toContain("A후속발언");
    expect(b2.calls[0].prompt).not.toContain(INDEPENDENT_NOTICE);
    // 2라운드 A(resume)는 B의 1라운드만 받는다 (독립 라운드로 오인해 본 위치를 0으로 두면 자기 발언까지 다시 받음)
    expect(a2.calls[0].prompt).toContain("B발언0");
    expect(a2.calls[0].prompt).not.toContain("A후속발언");
  });

  it("중지하면 돌고 있는 둘 다 끊고 stopped", async () => {
    const t = { active: 0, max: 0 };
    const a = new Tracked("a", t, text("A"), 500);
    const b = new Tracked("b", t, text("B"), 500);
    const { ac, events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")]);
    setTimeout(() => ac.abort(), 20);
    expect((await promise).status).toBe("stopped");
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(2);
    expect(events.some((e) => e.type === "turn_end")).toBe(false);
  });
});

describe("독립 1라운드와 진행 중 지시", () => {
  it("독립 1라운드 중 넣은 지시는 2라운드 첫 턴 직전에 저장되고 2라운드 전원에게 간다", async () => {
    const t = { active: 0, max: 0 };
    const q: string[] = [];
    const a = new Tracked("a", t, (i, n) => {
      if (n === 0) q.push("X");
      return text("A")(i, n);
    });
    const b = new Tracked("b", t, text("B"));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { takeDirectives: () => q.splice(0) });
    expect((await promise).status).toBe("done");
    const d = events.findIndex((e) => e.type === "directive");
    expect(events[d]).toEqual({ type: "directive", text: "X", round: 2 });
    expect(events.slice(0, d).filter((e) => e.type === "turn_end")).toHaveLength(2);
    expect(events[d + 1]).toMatchObject({ type: "turn_start", round: 2 });
    expect(b.calls[0].prompt).not.toContain("📣");
    expect(a.calls[1].prompt).toContain("📣 사용자 지시: X");
    expect(b.calls[1].prompt).toContain("📣 사용자 지시: X");
  });
});

describe("독립 1라운드와 라운드마다 확인", () => {
  it("독립 1라운드 두 발언이 끝난 뒤 멈춘다", async () => {
    const t = { active: 0, max: 0 };
    const a = new Tracked("a", t, text("A")), b = new Tracked("b", t, text("B"));
    const paused: number[] = [];
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], {
      rounds: 50, confirmEachRound: true, waitAtRoundEnd: async (round) => { paused.push(round); return "conclude"; },
    });
    expect((await promise).status).toBe("done");
    const p = events.findIndex((e) => e.type === "round_pause");
    expect(events[p]).toEqual({ type: "round_pause", round: 1 });
    expect(events.slice(0, p).filter((e) => e.type === "turn_end")).toHaveLength(2);
    expect(events[p + 1]).toEqual({ type: "rounds_end", reason: "user", round: 1 });
    expect(paused).toEqual([1]);
    expect(a.calls[0].prompt).toContain("라운드마다 확인");
  });
});

