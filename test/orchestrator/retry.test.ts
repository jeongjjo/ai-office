import { describe, expect, it } from "vitest";
import { planRetry } from "../../server/orchestrator/retry.ts";
import { restoreHistory } from "../../server/orchestrator/history.ts";
import type { Participant, SessionEvent } from "../../server/types.ts";

const ps: Participant[] = [
  { slotId: "s1", agentId: "a", role: "proposer", label: "A" },
  { slotId: "s2", agentId: "b", role: "critic", label: "B" },
];
const start = (rounds = 3, untilConsensus = false): SessionEvent => ({
  type: "session_start", topic: "t", participants: ps, rounds, ...(untilConsensus ? { untilConsensus: true as const } : {}),
});
const said = (slotId: string, round: number, agreed?: boolean): SessionEvent => ({
  type: "turn_end", slotId, round, text: `${slotId}-${round}`, ...(agreed !== undefined ? { agreement: { agreed } } : {}),
});
const fail: SessionEvent[] = [{ type: "error", slotId: "s2", message: "끊김" }, { type: "session_end", status: "failed" }];

describe("planRetry", () => {
  it("첫 토론 R2 두 번째 참가자에서 실패 → R2 index 1부터", () => {
    const ev = [start(), said("s1", 1), said("s2", 1), said("s1", 2), ...fail];
    expect(planRetry(ev, ps)).toEqual({ startRound: 1, rounds: 3, untilConsensus: false, from: { round: 2, index: 1, agreed: 0 } });
  });

  it("후속 구간 첫 발언에서 실패 → 그 구간 시작 라운드, 질문 포함", () => {
    const ev: SessionEvent[] = [
      start(1), said("s1", 1), said("s2", 1), { type: "summary_start", slotId: "s1" }, { type: "session_end", status: "done", result: "결론" },
      { type: "followup_start", question: "더 파봐", rounds: 2, startRound: 2 }, ...fail,
    ];
    expect(planRetry(ev, ps)).toEqual({ startRound: 2, rounds: 2, untilConsensus: false, question: "더 파봐", from: { round: 2, index: 0, agreed: 0 } });
  });

  it("결론 작성 중 실패 → 결론만", () => {
    const ev = [start(1), said("s1", 1), said("s2", 1), { type: "summary_start", slotId: "s1" } as SessionEvent, ...fail];
    expect(planRetry(ev, ps)).toMatchObject({ from: "summary" });
  });

  it("합의 모드: 끊긴 라운드에서 이미 예인 발언 수", () => {
    const ev = [start(10, true), said("s1", 1, false), said("s2", 1, false), said("s1", 2, true), ...fail];
    expect(planRetry(ev, ps)).toEqual({ startRound: 1, rounds: 10, untilConsensus: true, from: { round: 2, index: 1, agreed: 1 } });
  });

  it("합의로 넘어간 뒤(rounds_end) 실패 → 결론만", () => {
    const ev = [start(10, true), said("s1", 1, true), said("s2", 1, true), { type: "rounds_end", reason: "consensus", round: 1 } as SessionEvent, ...fail];
    expect(planRetry(ev, ps)).toMatchObject({ from: "summary" });
  });

  it("이전 재시도 뒤에 끝난 발언도 반영", () => {
    const ev: SessionEvent[] = [
      start(2), said("s1", 1), ...fail,
      { type: "retry_start", round: 1, mode: "resume" }, said("s2", 1), said("s1", 2), ...fail,
    ];
    expect(planRetry(ev, ps)).toMatchObject({ from: { round: 2, index: 1 } });
  });

  it("결론으로 재시도했다가 다시 끊김 → 결론만", () => {
    const ev: SessionEvent[] = [start(2), said("s1", 1), ...fail, { type: "retry_start", round: 1, mode: "conclude" }, ...fail];
    expect(planRetry(ev, ps)).toMatchObject({ from: "summary" });
  });

  it("모든 라운드 발언이 끝났으면 결론만", () => {
    const ev = [start(1), said("s1", 1), said("s2", 1), ...fail];
    expect(planRetry(ev, ps)).toMatchObject({ from: "summary" });
  });

  it("이미 결론이 난 구간 뒤 실패(후속 질문이 저장되기 전 중단) → 재시도 불가, 결론을 덮어쓰지 않는다", () => {
    const ev: SessionEvent[] = [
      start(1), said("s1", 1), said("s2", 1), { type: "summary_start", slotId: "s1" },
      { type: "session_end", status: "done", result: "결론" }, { type: "session_end", status: "interrupted" },
    ];
    expect(planRetry(ev, ps)).toBe("이미 결론이 난 구간입니다. 후속 질문을 다시 보내세요");
  });

  it("독립 1라운드: s2만 끝나고 s1 실패 → pending=[s1]", () => {
    const ev: SessionEvent[] = [{ ...start(), independentFirst: true } as SessionEvent, said("s2", 1), { type: "error", slotId: "s1", message: "x" }, { type: "session_end", status: "failed" }];
    expect(planRetry(ev, ps)).toEqual({ startRound: 1, rounds: 3, untilConsensus: false, independent: true, from: { round: 1, index: 0, agreed: 0, pending: ["s1"] } });
  });

  it("독립 1라운드가 끝났으면 2라운드는 기존 계산", () => {
    const ev: SessionEvent[] = [{ ...start(), independentFirst: true } as SessionEvent, said("s2", 1), said("s1", 1), said("s1", 2), ...fail];
    expect(planRetry(ev, ps)).toEqual({ startRound: 1, rounds: 3, untilConsensus: false, independent: true, from: { round: 2, index: 1, agreed: 0 } });
  });

  it("구간 시작 이벤트가 없으면 불가 사유", () => {
    expect(typeof planRetry([...fail], ps)).toBe("string");
  });
});

describe("restoreHistory + retry_start", () => {
  it("재시도 구간 발언까지 복원, nextRound는 마지막 라운드 다음", () => {
    const ev: SessionEvent[] = [start(2), said("s1", 1), ...fail, { type: "retry_start", round: 1, mode: "resume" }, said("s2", 1), said("s1", 2), said("s2", 2)];
    const h = restoreHistory(ev, ps);
    expect(h.transcript.map((m) => `${m.slotId}:${m.round}`)).toEqual(["s1:1", "s2:1", "s1:2", "s2:2"]);
    expect(h.nextRound).toBe(3);
  });

  it("지시 이벤트는 재개 위치에 영향이 없다", () => {
    const d = (round: number): SessionEvent => ({ type: "directive", text: "지시", round });
    const plain = [start(), said("s1", 1), said("s2", 1), said("s1", 2), ...fail];
    const withD = [start(), said("s1", 1), d(1), said("s2", 1), d(2), said("s1", 2), d(2), ...fail];
    expect(planRetry(withD, ps)).toEqual(planRetry(plain, ps));
  });

  it("라운드마다 확인 구간: 라운드 경계에서 끊기면 다음 라운드 첫 참가자부터, plan에 confirmEachRound", () => {
    const head: SessionEvent = { type: "session_start", topic: "t", participants: ps, rounds: 50, confirmEachRound: true };
    const ev: SessionEvent[] = [head, said("s1", 1), said("s2", 1), { type: "round_pause", round: 1 }, { type: "session_end", status: "interrupted" }];
    expect(planRetry(ev, ps)).toEqual({ startRound: 1, rounds: 50, untilConsensus: false, confirmEachRound: true, from: { round: 2, index: 0, agreed: 0 } });
  });

  it("라운드마다 확인 후속 구간도 플래그를 싣고, 결론 선택(rounds_end user) 뒤 끊기면 결론만", () => {
    const ev: SessionEvent[] = [
      start(1), said("s1", 1), said("s2", 1), { type: "summary_start", slotId: "s1" }, { type: "session_end", status: "done", result: "r" },
      { type: "followup_start", question: "q", rounds: 50, startRound: 2, confirmEachRound: true },
      said("s1", 2), said("s2", 2), { type: "round_pause", round: 2 }, { type: "rounds_end", reason: "user", round: 2 }, ...fail,
    ];
    expect(planRetry(ev, ps)).toEqual({ startRound: 2, rounds: 50, untilConsensus: false, confirmEachRound: true, question: "q", from: "summary" });
  });
});

