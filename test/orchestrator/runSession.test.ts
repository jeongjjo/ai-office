import { describe, expect, it } from "vitest";
import { runSession, type RunSessionOptions } from "../../server/orchestrator/runSession.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import { CONVERGE_MARKER } from "../../server/orchestrator/prompts.ts";
import type { History } from "../../server/orchestrator/history.ts";
import type { AgentEvent, Participant, SessionEvent } from "../../server/types.ts";

const P = (slotId: string, agentId: string, role: Participant["role"]): Participant => ({ slotId, agentId, role, label: slotId.toUpperCase() });
const speak = (text: string, resumeId?: string): AgentEvent[] => [
  { type: "status", state: "thinking" },
  { type: "text_delta", text },
  { type: "final", text, resumeId },
];

function setup(adapters: Record<string, FakeAgent>, participants: Participant[], extra: Partial<RunSessionOptions> = {}) {
  const events: SessionEvent[] = [];
  const ac = new AbortController();
  const promise = runSession({
    topic: "주제", participants, rounds: 3, adapters, workspaceDir: "/tmp/ws",
    signal: ac.signal, emit: (e) => events.push(e), turnTimeoutMs: 50, ...extra,
  });
  return { events, ac, promise };
}

describe("runSession", () => {
  it("도구 이벤트에 slotId를 붙여 전달한다", async () => {
    const a = new FakeAgent("a", (_i, n) => [
      { type: "tool_start", callId: "t1", kind: "read", target: "/r/a.ts" },
      { type: "tool_end", callId: "t1", ok: true },
      { type: "tool_notice", message: "안내" },
      ...speak(`a${n}`),
    ]);
    const { events, promise } = setup({ a }, [P("s1", "a", "proposer")], { rounds: 1 });
    await promise;
    expect(events).toContainEqual({ type: "tool_start", slotId: "s1", callId: "t1", kind: "read", target: "/r/a.ts" });
    expect(events).toContainEqual({ type: "tool_end", slotId: "s1", callId: "t1", ok: true });
    expect(events).toContainEqual({ type: "tool_notice", slotId: "s1", message: "안내" });
  });

  it("2슬롯×3라운드: A,B,A,B,A,B 후 summary_start, session_end done", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")]);
    const r = await promise;
    expect(events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && `${e.slotId}:${e.round}`))
      .toEqual(["s1:1", "s2:1", "s1:2", "s2:2", "s1:3", "s2:3"]);
    const tail = events.slice(-2);
    expect(events.find((e) => e.type === "summary_start")).toEqual({ type: "summary_start", slotId: "s1" });
    expect(tail.at(-1)).toEqual({ type: "session_end", status: "done", result: "a3" });
    expect(r).toEqual({ status: "done", result: "a3" });
    expect(events[0].type).toBe("session_start");
  });

  it("상대 발언 전달: B의 R1에 A의 R1, A의 R2에 B의 R1이 들어간다", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`A발언${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`B발언${n}`));
    await setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")]).promise;
    expect(b.calls[0].prompt).toContain("A발언0");
    expect(a.calls[1].prompt).toContain("B발언0");
    expect(a.calls[1].prompt).not.toContain("A발언0");
  });

  it("같은 agentId 두 슬롯은 resumeId를 각자 이어간다", async () => {
    const c = new FakeAgent("c", (_i, n) => speak(`t${n}`, `r${n}`));
    await setup({ c }, [P("s1", "c", "proposer"), P("s2", "c", "critic")], { rounds: 2 }).promise;
    // 호출 순서: s1(0) s2(1) s1(2) s2(3) summary s1(4)
    expect(c.calls[0].resumeId).toBeUndefined();
    expect(c.calls[1].resumeId).toBeUndefined();
    expect(c.calls[2].resumeId).toBe("r0");
    expect(c.calls[3].resumeId).toBe("r1");
    expect(c.calls[4].resumeId).toBe("r2");
  });

  it("resume 턴이 error면 resumeId 없이 전체 기록으로 1회 재시도", async () => {
    const a = new FakeAgent("a", (i, n) => (i.resumeId ? [{ type: "error", message: "resume 실패" }] : speak(`a${n}`, `ra${n}`)));
    const b = new FakeAgent("b", (_i, n) => speak(`B발언${n}`));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { rounds: 2 });
    expect((await promise).status).toBe("done");
    expect(a.calls[1].resumeId).toBe("ra0");
    expect(a.calls[2].resumeId).toBeUndefined();
    expect(a.calls[2].prompt).toContain("a0");
    expect(a.calls[2].prompt).toContain("B발언0");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  it("fatal error(격리 차단)는 resume 턴이어도 폴백 재시도 없이 실패하고 메시지를 남긴다", async () => {
    const a = new FakeAgent("a", (i, n) => (i.resumeId ? [{ type: "error", message: "MCP 도구 호출 차단: x.y", fatal: true }] : speak(`a${n}`, `ra${n}`)));
    const b = new FakeAgent("b", (_i, n) => speak(`B발언${n}`));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { rounds: 2 });
    expect((await promise).status).toBe("failed");
    expect(a.calls).toHaveLength(2);
    expect(events.some((e) => e.type === "error" && e.message.includes("MCP 도구 호출 차단: x.y"))).toBe(true);
  });

  it("빈 final이면 failed + error, 이전 turn_end는 유지", async () => {
    const a = new FakeAgent("a", () => speak("a"));
    const b = new FakeAgent("b", () => [{ type: "final", text: "  " }]);
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")]);
    expect((await promise).status).toBe("failed");
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
    expect(events.find((e) => e.type === "error")).toMatchObject({ slotId: "s2" });
    expect(events.at(-1)).toEqual({ type: "session_end", status: "failed" });
  });

  it("hang이면 타임아웃 후 failed", async () => {
    const a = new FakeAgent("a", () => "hang");
    const b = new FakeAgent("b", () => speak("b"));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")]);
    expect((await promise).status).toBe("failed");
    expect(events.find((e) => e.type === "error")).toMatchObject({ slotId: "s1" });
    expect(b.calls).toHaveLength(0);
  });

  it("결론 정리 중 abort하면 stopped", async () => {
    let ac!: AbortController;
    const a = new FakeAgent("a", (i, n) => (n === 1 ? (setTimeout(() => ac.abort(), 5), "hang") : speak("a")));
    const b = new FakeAgent("b", () => speak("b"));
    const s = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { rounds: 1, turnTimeoutMs: 5000 });
    ac = s.ac;
    expect((await s.promise).status).toBe("stopped");
    expect(s.events.some((e) => e.type === "summary_start")).toBe(true);
    expect(s.events.at(-1)).toEqual({ type: "session_end", status: "stopped" });
  });

  it("결론 작성자는 첫 proposer 슬롯", async () => {
    const a = new FakeAgent("a", () => speak("a"));
    const b = new FakeAgent("b", () => speak("b"));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "critic"), P("s2", "b", "proposer")], { rounds: 1 });
    await promise;
    expect(events.find((e) => e.type === "summary_start")).toEqual({ type: "summary_start", slotId: "s2" });
  });

  it("status·text_delta는 slotId를 붙여 중계한다", async () => {
    const a = new FakeAgent("a", () => [{ type: "status", state: "tool", detail: "웹 검색" }, ...speak("a")]);
    const b = new FakeAgent("b", () => speak("b"));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { rounds: 1 });
    await promise;
    expect(events).toContainEqual({ type: "status", slotId: "s1", state: "tool", detail: "웹 검색" });
    expect(events).toContainEqual({ type: "text_delta", slotId: "s1", text: "a" });
  });

describe("runSession 참고 폴더", () => {
  it("referenceDir를 모든 호출과 session_start에 전달한다", async () => {
    const a = new FakeAgent("a", () => speak("a"));
    const b = new FakeAgent("b", () => speak("b"));
    const { events, promise } = setup({ a, b }, [P("s1", "a", "proposer"), P("s2", "b", "critic")], { rounds: 1, referenceDir: "/repo" });
    await promise;
    expect([...a.calls, ...b.calls].every((c) => c.referenceDir === "/repo")).toBe(true);
    expect(a.calls[0].systemPrompt).toContain("/repo");
    expect(events[0]).toMatchObject({ type: "session_start", referenceDir: "/repo" });
  });
});
});

describe("runSession 후속 재개", () => {
  const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
  const history: History = { directives: [],
    transcript: [
      { slotId: "s1", label: "S1", role: "proposer", round: 2, text: "A2" },
      { slotId: "s2", label: "S2", role: "critic", round: 2, text: "B2" },
    ],
    followups: [],
    previousResult: "직전결론본문",
    nextRound: 3,
  };
  const resume = { question: "권한 더 파봐", history, resumeIds: { s1: "ra", s2: "rb" } };

  it("resume: session_start 대신 followup_start 먼저, turn_start 라운드 3,4", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const { events, promise } = setup({ a, b }, ps, { rounds: 2, resume });
    await promise;
    expect(events[0]).toEqual({ type: "followup_start", question: "권한 더 파봐", rounds: 2, startRound: 3 });
    expect(events.some((e) => e.type === "session_start")).toBe(false);
    expect(events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && `${e.slotId}:${e.round}`))
      .toEqual(["s1:3", "s2:3", "s1:4", "s2:4"]);
  });

  it("resume: 첫 호출에 저장된 resumeId 전달, 첫 턴 프롬프트에 질문과 직전 결론", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    await setup({ a, b }, ps, { rounds: 1, resume }).promise;
    expect(a.calls[0].resumeId).toBe("ra");
    expect(b.calls[0].resumeId).toBe("rb");
    for (const c of [a.calls[0], b.calls[0]]) {
      expect(c.prompt).toContain("권한 더 파봐");
      expect(c.prompt).toContain("직전결론본문");
    }
  });

  it("resume: 직전 구간에서 내 마지막 발언 이후 상대 발언이 첫 턴 프롬프트에 포함", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    await setup({ a, b }, ps, { rounds: 1, resume }).promise;
    expect(a.calls[0].prompt).toContain("B2");
    expect(a.calls[0].prompt).not.toContain("A2");
    expect(b.calls[0].prompt).toContain("a0");
    expect(b.calls[0].prompt).not.toContain("B2");
  });

  it("resume: 마지막 후속 라운드에만 수렴 지시, 결론 프롬프트에 직전 결론·질문", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    await setup({ a, b }, ps, { rounds: 2, resume }).promise;
    expect(a.calls[0].prompt).not.toContain(CONVERGE_MARKER);
    expect(a.calls[0].prompt).toContain("[후속 질문 · 라운드 1/2]");
    expect(a.calls[1].prompt).toContain(CONVERGE_MARKER);
    expect(a.calls[1].prompt).not.toContain("직전결론본문");
    const summary = a.calls[2].prompt;
    expect(summary).toContain("최신 결론 전체");
    expect(summary).toContain("권한 더 파봐");
    expect(summary).toContain("직전결론본문");
  });

  it("중단된 이전 후속 질문: 못 본 참가자의 첫 턴에 질문이 그 구간 발언 앞에 들어간다", async () => {
    // 질문 qA(R3)에 s1만 답하고 중지된 뒤 qB로 재개
    const h: History = { directives: [],
      transcript: [...history.transcript, { slotId: "s1", label: "S1", role: "proposer", round: 3, text: "A3" }],
      followups: [{ question: "qA", startRound: 3 }],
      previousResult: "직전결론본문",
      nextRound: 4,
    };
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    await setup({ a, b }, ps, { rounds: 1, resume: { question: "qB", history: h, resumeIds: { s1: "ra", s2: "rb" } } }).promise;
    const p2 = b.calls[0].prompt;
    expect(b.calls[0].resumeId).toBe("rb");
    expect(p2).toContain("qA");
    expect(p2).toContain("qB");
    expect(p2.indexOf("qA")).toBeLessThan(p2.indexOf("A3"));
    // s1은 qA 구간에서 발언했으므로 qA를 이미 봤다
    expect(a.calls[0].prompt).not.toContain("qA");
  });

  it("onResume: 성공 턴의 resumeId마다 (slotId, id) 호출, 결론 턴 포함", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`, `ra${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`, `rb${n}`));
    const got: string[] = [];
    await setup({ a, b }, ps, { rounds: 1, onResume: (s, r) => got.push(`${s}=${r}`) }).promise;
    expect(got).toEqual(["s1=ra0", "s2=rb0", "s1=ra1"]);
  });

  it("resume인데 슬롯 resumeId가 없으면 처음부터 폴백 프롬프트(전체 기록)로 새 세션", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    await setup({ a, b }, ps, { rounds: 1, resume: { ...resume, resumeIds: {} } }).promise;
    expect(a.calls[0].resumeId).toBeUndefined();
    expect(a.calls[0].prompt).toContain("전체 기록");
    expect(a.calls[0].prompt).toContain("A2");
    expect(a.calls[0].prompt).toContain("후속 질문: 권한 더 파봐");
    expect(a.calls).toHaveLength(2); // 첫 턴 + 결론, 재시도 없음
  });

  it("resume 폴백: resumeId 턴 error → 폴백 프롬프트에 이전 기록과 후속 질문 구분선", async () => {
    const a = new FakeAgent("a", (i, n) => (i.resumeId ? [{ type: "error", message: "resume 실패" }] : speak(`a${n}`)));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const { promise } = setup({ a, b }, ps, { rounds: 1, resume });
    expect((await promise).status).toBe("done");
    const fb = a.calls[1].prompt;
    expect(a.calls[1].resumeId).toBeUndefined();
    expect(fb).toContain("A2");
    expect(fb).toContain("후속 질문: 권한 더 파봐");
    expect(fb).toContain("직전결론본문");
  });

  it("resume 실패 턴의 부분 출력은 폴백 재시도 전에 비운다 (replace 빈 델타)", async () => {
    const a = new FakeAgent("a", (i, n) => (i.resumeId ? [{ type: "text_delta", text: "망가진" }, { type: "error", message: "resume 실패" }] : speak(`a${n}`)));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const { events, promise } = setup({ a, b }, ps, { rounds: 1, resume });
    await promise;
    const s1 = events.filter((e) => e.type === "text_delta" && e.slotId === "s1");
    const broken = s1.findIndex((e) => e.type === "text_delta" && e.text === "망가진");
    expect(s1[broken + 1]).toEqual({ type: "text_delta", slotId: "s1", text: "", replace: true });
  });
});

describe("runSession 합의 모드·결론 요청", () => {
  const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
  const turns = (events: SessionEvent[]) =>
    events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && `${e.slotId}:${e.round}`);
  /** n번째 호출(0부터)부터 예 */
  const agreeFrom = (id: string, from: number) =>
    new FakeAgent(id, (_i, n) => speak(`${id}${n}\n\n${n >= from ? "[합의: 예]" : "[합의: 아니오 - 쟁점"+n+"]"}`));

  it("R2에 전원 예 → rounds_end consensus 후 결론", async () => {
    const { events, promise } = setup({ a: agreeFrom("a", 1), b: agreeFrom("b", 1) }, ps, { untilConsensus: true });
    const r = await promise;
    expect(turns(events)).toEqual(["s1:1", "s2:1", "s1:2", "s2:2"]);
    const i = events.findIndex((e) => e.type === "rounds_end");
    expect(events[i]).toEqual({ type: "rounds_end", reason: "consensus", round: 2 });
    expect(events[i + 1].type).toBe("summary_start");
    expect(r.status).toBe("done");
    expect(events[0]).toMatchObject({ type: "session_start", rounds: 10, untilConsensus: true });
  });

  it("turn_end에 agreement가 실린다", async () => {
    const { events, promise } = setup({ a: agreeFrom("a", 1), b: agreeFrom("b", 1) }, ps, { untilConsensus: true });
    await promise;
    const ends = events.filter((e) => e.type === "turn_end");
    expect(ends[0]).toMatchObject({ agreement: { agreed: false, issue: "쟁점0" } });
    expect(ends[2]).toMatchObject({ agreement: { agreed: true } });
  });

  it("라운드마다 새로 판정: R1 A만 예, R2 B만 예 → R3 진행", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(n === 0 || n >= 2 ? "a\n[합의: 예]" : "a\n[합의: 아니오 - x]"));
    const b = new FakeAgent("b", (_i, n) => speak(n >= 1 ? "b\n[합의: 예]" : "b\n[합의: 아니오 - y]"));
    const { events, promise } = setup({ a, b }, ps, { untilConsensus: true });
    await promise;
    expect(turns(events)).toEqual(["s1:1", "s2:1", "s1:2", "s2:2", "s1:3", "s2:3"]);
  });

  it("끝까지 아니오 → 10라운드 후 rounds_end max", async () => {
    const { events, promise } = setup({ a: agreeFrom("a", 99), b: agreeFrom("b", 99) }, ps, { untilConsensus: true });
    await promise;
    expect(turns(events)).toHaveLength(20);
    expect(events.find((e) => e.type === "rounds_end")).toEqual({ type: "rounds_end", reason: "max", round: 10 });
  });

  it("무제한(rounds 50): 끝까지 아니오면 숨은 상한 50라운드에서 rounds_end max", async () => {
    const { events, promise } = setup({ a: agreeFrom("a", 999), b: agreeFrom("b", 999) }, ps, { untilConsensus: true, rounds: 50 });
    await promise;
    expect(events[0]).toMatchObject({ type: "session_start", rounds: 50, untilConsensus: true });
    expect(turns(events)).toHaveLength(100);
    expect(events.find((e) => e.type === "rounds_end")).toEqual({ type: "rounds_end", reason: "max", round: 50 });
  });

  it("표시 없는 발언은 합의로 세지 않고 agreement도 없다", async () => {
    const a = new FakeAgent("a", () => speak("표시 없음"));
    const { events, promise } = setup({ a, b: agreeFrom("b", 0) }, ps, { untilConsensus: true });
    await promise;
    expect(turns(events)).toHaveLength(20);
    expect(events.find((e) => e.type === "turn_end" && e.slotId === "s1")).not.toHaveProperty("agreement");
  });

  it("숫자 모드: 표시가 있어도 agreement·rounds_end 없음", async () => {
    const { events, promise } = setup({ a: agreeFrom("a", 0), b: agreeFrom("b", 0) }, ps);
    await promise;
    expect(turns(events)).toHaveLength(6);
    expect(events.some((e) => e.type === "rounds_end")).toBe(false);
    expect(events.find((e) => e.type === "turn_end")).not.toHaveProperty("agreement");
  });

  for (const untilConsensus of [false, true]) {
    it(`결론 요청(${untilConsensus ? "합의" : "숫자"} 모드): 현재 발언 후 남은 턴 없이 결론`, async () => {
      const events: SessionEvent[] = [];
      const a = agreeFrom("a", 99), b = agreeFrom("b", 99);
      const r = await runSession({
        topic: "주제", participants: ps, rounds: 3, untilConsensus, adapters: { a, b }, workspaceDir: "/tmp/ws",
        signal: new AbortController().signal, emit: (e) => events.push(e), turnTimeoutMs: 50,
        shouldConclude: () => events.some((e) => e.type === "turn_end"),
      });
      expect(turns(events)).toEqual(["s1:1"]);
      const i = events.findIndex((e) => e.type === "rounds_end");
      expect(events[i]).toEqual({ type: "rounds_end", reason: "user", round: 1 });
      expect(events[i + 1].type).toBe("summary_start");
      expect(r.status).toBe("done");
    });
  }

  it("결론 정리 중 결론 요청은 영향 없음", async () => {
    const events: SessionEvent[] = [];
    const r = await runSession({
      topic: "주제", participants: ps, rounds: 1, adapters: { a: agreeFrom("a", 0), b: agreeFrom("b", 0) }, workspaceDir: "/tmp/ws",
      signal: new AbortController().signal, emit: (e) => events.push(e), turnTimeoutMs: 50,
      shouldConclude: () => events.some((e) => e.type === "summary_start"),
    });
    expect(r.status).toBe("done");
    expect(events.filter((e) => e.type === "summary_start")).toHaveLength(1);
    expect(events.some((e) => e.type === "rounds_end")).toBe(false);
  });

  it("후속 합의 모드: 상한은 구간 기준, 라운드 번호는 세션 기준", async () => {
    const history: History = { directives: [], transcript: [
      { slotId: "s1", label: "S1", role: "proposer", round: 3, text: "A3" },
      { slotId: "s2", label: "S2", role: "critic", round: 3, text: "B3" },
    ], followups: [], previousResult: "r", nextRound: 4 };
    const { events, promise } = setup({ a: agreeFrom("a", 99), b: agreeFrom("b", 99) }, ps, {
      untilConsensus: true, resume: { question: "q", history, resumeIds: { s1: "ra", s2: "rb" } },
    });
    await promise;
    expect(events[0]).toEqual({ type: "followup_start", question: "q", rounds: 10, startRound: 4, untilConsensus: true });
    expect(turns(events).at(0)).toBe("s1:4");
    expect(turns(events).at(-1)).toBe("s2:13");
    expect(events.find((e) => e.type === "rounds_end")).toEqual({ type: "rounds_end", reason: "max", round: 13 });
  });
});

describe("runSession 재시도", () => {
  const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
  const turns = (events: SessionEvent[]) =>
    events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && `${e.slotId}:${e.round}`);
  const said = (slotId: string, round: number, text = `${slotId}-${round}`) =>
    ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text }) as const;
  const history = (transcript: History["transcript"], extra: Partial<History> = {}): History => ({
    transcript, followups: [], directives: [], nextRound: Math.max(0, ...transcript.map((m) => m.round)) + 1, ...extra,
  });

  it("R2 두 번째 참가자부터 이어서 남은 라운드와 결론, 첫 이벤트는 retry_start", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const plan = { startRound: 1, rounds: 3, untilConsensus: false, from: { round: 2, index: 1, agreed: 0 } };
    const { events, promise } = setup({ a, b }, ps, {
      rounds: 3, retry: { plan, mode: "resume", history: history([said("s1", 1), said("s2", 1), said("s1", 2)]), resumeIds: { s1: "ra", s2: "rb" } },
    });
    const r = await promise;
    expect(events[0]).toEqual({ type: "retry_start", round: 2, mode: "resume" });
    expect(events.some((e) => e.type === "session_start" || e.type === "followup_start")).toBe(false);
    expect(turns(events)).toEqual(["s2:2", "s1:3", "s2:3"]);
    expect(r.status).toBe("done");
    expect(b.calls[0].resumeId).toBe("rb");
    expect(b.calls[0].prompt).toContain("s1-2"); // 끊기기 전 상대 발언
  });

  it("conclude 모드: 발언 없이 바로 결론, 결론 프롬프트에 기존 발언", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const plan = { startRound: 1, rounds: 3, untilConsensus: false, from: { round: 2, index: 1, agreed: 0 } };
    const { events, promise } = setup({ a, b }, ps, {
      rounds: 3, retry: { plan, mode: "conclude", history: history([said("s1", 1), said("s2", 1)]), resumeIds: {} },
    });
    await promise;
    expect(events[0]).toEqual({ type: "retry_start", round: 2, mode: "conclude" });
    expect(turns(events)).toEqual([]);
    expect(events.find((e) => e.type === "summary_start")).toBeTruthy();
    expect(a.calls[0].prompt).toContain("s2-1");
  });

  it("후속 구간 첫 발언에서 끊김 → 재시도 첫 턴이 그 질문과 직전 결론을 받는다", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const plan = { startRound: 2, rounds: 1, untilConsensus: false, question: "더 파봐", from: { round: 2, index: 0, agreed: 0 } };
    const h = history([said("s1", 1), said("s2", 1)], { followups: [{ question: "더 파봐", startRound: 2 }], previousResult: "옛결론", nextRound: 2 });
    await setup({ a, b }, ps, { rounds: 1, retry: { plan, mode: "resume", history: h, resumeIds: { s1: "ra", s2: "rb" } } }).promise;
    expect(a.calls[0].prompt).toContain("더 파봐");
    expect(a.calls[0].prompt).toContain("옛결론");
    expect(b.calls[0].prompt).toContain("더 파봐");
  });

  it("합의 모드: 끊긴 라운드의 기존 예를 이어 세서 전원 합의면 결론", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}\n\n[합의: 예]`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}\n\n[합의: 예]`));
    const plan = { startRound: 1, rounds: 10, untilConsensus: true, from: { round: 2, index: 1, agreed: 1 } };
    const { events, promise } = setup({ a, b }, ps, {
      rounds: 10, untilConsensus: true,
      retry: { plan, mode: "resume", history: history([said("s1", 1), said("s2", 1), said("s1", 2)]), resumeIds: { s1: "ra", s2: "rb" } },
    });
    await promise;
    expect(turns(events)).toEqual(["s2:2"]);
    expect(events.find((e) => e.type === "rounds_end")).toEqual({ type: "rounds_end", reason: "consensus", round: 2 });
  });

  it("끊긴 발언부터 재시도인데 결론 단계였으면 retry_start는 conclude (구분선이 '결론'으로 보이게)", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const plan = { startRound: 1, rounds: 1, untilConsensus: false, from: "summary" as const };
    const { events, promise } = setup({ a, b }, ps, {
      rounds: 1, retry: { plan, mode: "resume", history: history([said("s1", 1), said("s2", 1)]), resumeIds: {} },
    });
    await promise;
    expect(events[0]).toEqual({ type: "retry_start", round: 1, mode: "conclude" });
  });

  it("이어갈 CLI 세션이 없는 슬롯은 전체 기록 폴백 프롬프트", async () => {
    const a = new FakeAgent("a", (_i, n) => speak(`a${n}`));
    const b = new FakeAgent("b", (_i, n) => speak(`b${n}`));
    const plan = { startRound: 1, rounds: 2, untilConsensus: false, from: { round: 1, index: 1, agreed: 0 } };
    await setup({ a, b }, ps, { rounds: 2, retry: { plan, mode: "resume", history: history([said("s1", 1, "첫발언")]), resumeIds: { s1: "ra" } } }).promise;
    expect(b.calls[0].resumeId).toBeUndefined();
    expect(b.calls[0].prompt).toContain("전체 기록");
    expect(b.calls[0].prompt).toContain("첫발언");
  });
});

describe("runSession 진행 중 지시", () => {
  const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
  const D = "📣 사용자 지시:";
  const turns = (events: SessionEvent[]) =>
    events.filter((e) => e.type === "turn_start" || e.type === "directive" || e.type === "summary_start" || e.type === "rounds_end")
      .map((e) => (e.type === "turn_start" ? `${e.slotId}:${e.round}` : e.type === "directive" ? `d:${e.text}:${e.round}` : e.type));
  /** 지정한 호출 중에 지시를 대기열에 넣는 가짜 어댑터 */
  const agent = (id: string, q: string[], inject: Record<number, string[]> = {}) =>
    new FakeAgent(id, (_i, n) => {
      q.push(...(inject[n] ?? []));
      return speak(`${id}${n}`);
    });

  it("A R1 중 넣은 지시: B R1·A R2 프롬프트에 한 번씩, B R2엔 없음, 결론에도", async () => {
    const q: string[] = [];
    const a = agent("a", q, { 0: ["비용은 빼"] }), b = agent("b", q);
    const { events, promise } = setup({ a, b }, ps, { rounds: 2, takeDirectives: () => q.splice(0) });
    expect((await promise).status).toBe("done");
    expect(turns(events)).toEqual(["s1:1", "d:비용은 빼:1", "s2:1", "s1:2", "s2:2", "summary_start"]);
    expect(b.calls[0].prompt).toContain(`${D} 비용은 빼`);
    expect(a.calls[1].prompt).toContain(`${D} 비용은 빼`);
    expect(b.calls[1].prompt).not.toContain(D);
    expect(a.calls[2].prompt).toContain("사용자 지시 (순서대로):\n1. 비용은 빼");
  });

  it("턴 사이 지시 2건은 순서대로 둘 다 전달", async () => {
    const q: string[] = [];
    const a = agent("a", q, { 0: ["X", "Y"] }), b = agent("b", q);
    const { events, promise } = setup({ a, b }, ps, { rounds: 2, takeDirectives: () => q.splice(0) });
    await promise;
    expect(turns(events).slice(0, 4)).toEqual(["s1:1", "d:X:1", "d:Y:1", "s2:1"]);
    expect(b.calls[0].prompt).toMatch(new RegExp(`${D} X[\\s\\S]*${D} Y`));
    expect(b.calls[1].prompt).not.toContain(D);
  });

  it("마지막 턴 중 넣은 지시: summary_start 직전 directive, 결론 프롬프트에 포함", async () => {
    const q: string[] = [];
    const a = agent("a", q), b = agent("b", q, { 0: ["짧게"] });
    const { events, promise } = setup({ a, b }, ps, { rounds: 1, takeDirectives: () => q.splice(0) });
    await promise;
    expect(turns(events)).toEqual(["s1:1", "s2:1", "d:짧게:1", "summary_start"]);
    expect(a.calls[1].prompt).toContain("사용자 지시 (순서대로):\n1. 짧게");
  });

  it("지시 후 결론 요청: rounds_end → directive → summary_start, 결론 프롬프트에 지시", async () => {
    const q: string[] = [];
    const a = agent("a", q, { 0: ["X"] }), b = agent("b", q);
    const { events, promise } = setup({ a, b }, ps, {
      rounds: 3, takeDirectives: () => q.splice(0), shouldConclude: () => a.calls.length > 0, // A R1이 끝난 뒤
    });
    await promise;
    expect(turns(events)).toEqual(["s1:1", "rounds_end", "d:X:1", "summary_start"]);
    expect(a.calls[1].prompt).toContain("1. X");
  });

  it("재시도: 기록의 지시 중 각자 아직 못 받은 것만 첫 턴에 전달", async () => {
    const q: string[] = [];
    const a = agent("a", q), b = agent("b", q);
    const said = (slotId: string, round: number) =>
      ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text: `${slotId}-${round}` }) as const;
    const history: History = {
      transcript: [said("s1", 1), said("s2", 1), said("s1", 2)], followups: [], nextRound: 3,
      directives: [{ text: "X", round: 2, position: 2 }, { text: "Y", round: 2, position: 3 }],
    };
    const plan = { startRound: 1, rounds: 3, untilConsensus: false, from: { round: 2, index: 1, agreed: 0 } };
    const { events, promise } = setup({ a, b }, ps, {
      rounds: 3, takeDirectives: () => q.splice(0), retry: { plan, mode: "resume", history, resumeIds: { s1: "ra", s2: "rb" } },
    });
    await promise;
    expect(events.some((e) => e.type === "directive")).toBe(false); // 기록의 지시는 다시 저장하지 않는다
    expect(b.calls[0].prompt).toMatch(new RegExp(`${D} X[\\s\\S]*s1-2[\\s\\S]*${D} Y`));
    expect(a.calls[0].prompt).toContain(`${D} Y`); // a는 X 뒤에 발언했으므로 Y만
    expect(a.calls[0].prompt).not.toContain(`${D} X`);
    expect(b.calls[1].prompt).not.toContain(D);
  });

  it("이어갈 세션이 없으면 폴백 프롬프트(전체 기록)에 지시 구분선", async () => {
    const q: string[] = [];
    const a = agent("a", q), b = agent("b", q);
    const said = (slotId: string, round: number) =>
      ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text: `${slotId}-${round}` }) as const;
    const history: History = { transcript: [said("s1", 1)], followups: [], nextRound: 2, directives: [{ text: "X", round: 1, position: 1 }] };
    const plan = { startRound: 1, rounds: 1, untilConsensus: false, from: { round: 1, index: 1, agreed: 0 } };
    const { promise } = setup({ a, b }, ps, { rounds: 1, retry: { plan, mode: "resume", history, resumeIds: {} } });
    await promise;
    expect(b.calls[0].prompt).toContain("이전 대화 세션을 이어갈 수 없어");
    expect(b.calls[0].prompt).toMatch(new RegExp(`s1-1[\\s\\S]*${D} X`));
  });

  it("후속 질문: 결론이 난 구간의 지시는 다시 보내지 않고 결론 지시 목록에도 넣지 않는다", async () => {
    const q: string[] = [];
    const a = agent("a", q), b = agent("b", q);
    const said = (slotId: string, round: number) =>
      ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text: `${slotId}-${round}` }) as const;
    const history: History = {
      transcript: [said("s1", 1), said("s2", 1)], followups: [], nextRound: 2, previousResult: "직전 결론",
      directives: [{ text: "결론에 비용표", round: 1, position: 2, concluded: true }],
    };
    const { promise } = setup({ a, b }, ps, { rounds: 1, resume: { question: "보안은?", history, resumeIds: { s1: "ra", s2: "rb" } } });
    await promise;
    expect(a.calls[0].prompt).not.toContain(D);
    expect(b.calls[0].prompt).not.toContain(D);
    expect(a.calls[0].prompt).not.toContain("사용자 지시를 우선 반영해");
    expect(a.calls[1].prompt).not.toContain("사용자 지시 (순서대로)");
  });

  it("후속 질문: 결론 없이 끝난 구간의 지시는 못 받은 참가자에게 전달", async () => {
    const q: string[] = [];
    const a = agent("a", q), b = agent("b", q);
    const said = (slotId: string, round: number) =>
      ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text: `${slotId}-${round}` }) as const;
    const history: History = {
      transcript: [said("s1", 1)], followups: [], nextRound: 2, directives: [{ text: "X", round: 1, position: 1 }],
    };
    const { promise } = setup({ a, b }, ps, { rounds: 1, resume: { question: "이어서", history, resumeIds: { s1: "ra", s2: "rb" } } });
    await promise;
    expect(a.calls[0].prompt).toContain(`${D} X`);
    expect(b.calls[0].prompt).toContain(`${D} X`);
    expect(a.calls[1].prompt).toContain("사용자 지시 (순서대로):\n1. X");
  });
});


describe("runSession 라운드마다 확인", () => {
  const ps = [P("s1", "a", "proposer"), P("s2", "b", "critic")];
  type Action = "continue" | "conclude";
  const flow = (events: SessionEvent[]) =>
    events.flatMap((e) =>
      e.type === "turn_start" ? [`${e.slotId}:${e.round}`]
      : e.type === "round_pause" ? [`pause:${e.round}`]
      : e.type === "round_resume" ? [`resume:${e.round}`]
      : e.type === "rounds_end" ? [`end:${e.reason}:${e.round}`]
      : e.type === "directive" ? [`d:${e.text}`]
      : e.type === "summary_start" ? ["summary"]
      : [],
    );
  const waiter = (answers: Action[], onWait?: (round: number) => void) => {
    const rounds: number[] = [];
    return { rounds, fn: async (round: number): Promise<Action> => { rounds.push(round); onWait?.(round); return answers.shift() ?? "conclude"; } };
  };
  const agents = () => ({ a: new FakeAgent("a", (_i, n) => speak(`a${n}`)), b: new FakeAgent("b", (_i, n) => speak(`b${n}`)) });

  it("R1 뒤 멈춤→계속→재개, R2 뒤 결론 선택 → rounds_end user → 결론", async () => {
    const w = waiter(["continue", "conclude"]);
    const { events, promise } = setup(agents(), ps, { rounds: 50, confirmEachRound: true, waitAtRoundEnd: w.fn });
    expect((await promise).status).toBe("done");
    expect(flow(events)).toEqual(["s1:1", "s2:1", "pause:1", "resume:1", "s1:2", "s2:2", "pause:2", "end:user:2", "summary"]);
    expect(w.rounds).toEqual([1, 2]);
    expect(events.at(-1)).toMatchObject({ type: "session_end", status: "done" });
  });

  it("멈춤 중 abort → stopped, 결론 없음", async () => {
    const ac = new AbortController();
    const { events, promise } = setup(agents(), ps, {
      rounds: 50, confirmEachRound: true, signal: ac.signal,
      waitAtRoundEnd: () => { setTimeout(() => ac.abort(), 5); return new Promise<Action>(() => {}); },
    });
    expect((await promise).status).toBe("stopped");
    expect(flow(events)).toEqual(["s1:1", "s2:1", "pause:1"]);
  });

  it("마지막 발언 중 결론 요청 → 멈추지 않고 결론", async () => {
    const ads = agents();
    const w = waiter([]);
    const { events, promise } = setup(ads, ps, { rounds: 50, confirmEachRound: true, waitAtRoundEnd: w.fn, shouldConclude: () => ads.b.calls.length > 0 });
    await promise;
    expect(flow(events)).toEqual(["s1:1", "s2:1", "end:user:1", "summary"]);
    expect(w.rounds).toEqual([]);
  });

  it("멈춤 중 넣은 지시: 계속하면 R2 첫 턴 직전 저장, R2 프롬프트에 포함", async () => {
    const q: string[] = [];
    const ads = agents();
    const w = waiter(["continue", "conclude"], (round) => { if (round === 1) q.push("보안 위주로"); });
    const { events, promise } = setup(ads, ps, { rounds: 50, confirmEachRound: true, waitAtRoundEnd: w.fn, takeDirectives: () => q.splice(0) });
    await promise;
    expect(flow(events).slice(0, 6)).toEqual(["s1:1", "s2:1", "pause:1", "resume:1", "d:보안 위주로", "s1:2"]);
    expect(ads.a.calls[1].prompt).toContain("📣 사용자 지시: 보안 위주로");
  });

  it("상한(50) 라운드 뒤엔 멈추지 않고 rounds_end max", async () => {
    const w = { fn: async (): Promise<Action> => "continue" };
    const { events, promise } = setup(agents(), ps, { rounds: 50, confirmEachRound: true, waitAtRoundEnd: w.fn });
    expect((await promise).status).toBe("done");
    expect(events.filter((e) => e.type === "round_pause")).toHaveLength(49);
    expect(flow(events).slice(-2)).toEqual(["end:max:50", "summary"]);
  });

  it("재시도: 다음 라운드부터 이어서 다시 멈춘다", async () => {
    const said = (slotId: string, round: number) =>
      ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text: `${slotId}-${round}` }) as const;
    const history: History = { transcript: [said("s1", 1), said("s2", 1)], followups: [], directives: [], nextRound: 2 };
    const plan = { startRound: 1, rounds: 50, untilConsensus: false, from: { round: 2, index: 0, agreed: 0 } };
    const w = waiter(["conclude"]);
    const { events, promise } = setup(agents(), ps, {
      rounds: 50, confirmEachRound: true, waitAtRoundEnd: w.fn, retry: { plan, mode: "resume", history, resumeIds: {} },
    });
    await promise;
    expect(events[0]).toEqual({ type: "retry_start", round: 2, mode: "resume" });
    expect(flow(events)).toEqual(["s1:2", "s2:2", "pause:2", "end:user:2", "summary"]);
  });

  it("첫 구간 session_start·후속 followup_start에 confirmEachRound가 실린다", async () => {
    const { events, promise } = setup(agents(), ps, { rounds: 50, confirmEachRound: true, waitAtRoundEnd: waiter([]).fn });
    await promise;
    expect(events[0]).toMatchObject({ type: "session_start", rounds: 50, confirmEachRound: true });
    const said = (slotId: string, round: number) =>
      ({ slotId, label: slotId.toUpperCase(), role: slotId === "s1" ? "proposer" : "critic", round, text: `${slotId}-${round}` }) as const;
    const history: History = { transcript: [said("s1", 1), said("s2", 1)], followups: [], directives: [], nextRound: 2, previousResult: "r" };
    const f = setup(agents(), ps, { rounds: 50, confirmEachRound: true, waitAtRoundEnd: waiter([]).fn, resume: { question: "q", history, resumeIds: {} } });
    await f.promise;
    expect(f.events[0]).toMatchObject({ type: "followup_start", rounds: 50, startRound: 2, confirmEachRound: true });
    expect(flow(f.events)).toEqual(["s1:2", "s2:2", "pause:2", "end:user:2", "summary"]);
  });
});
