import { describe, expect, it } from "vitest";
import { interleave, restoreHistory, type Directive, type Said } from "../../server/orchestrator/history.ts";
import type { Participant, SessionEvent } from "../../server/types.ts";

const ps: Participant[] = [
  { slotId: "s1", agentId: "claude", role: "proposer", label: "Claude" },
  { slotId: "s2", agentId: "codex", role: "critic", label: "Codex" },
];
const start: SessionEvent = { type: "session_start", topic: "주제", participants: ps, rounds: 2 };
const ts = (slotId: string, round: number): SessionEvent => ({ type: "turn_start", slotId, agentId: "x", round, role: "proposer" });
const te = (slotId: string, round: number, text: string): SessionEvent => ({ type: "turn_end", slotId, round, text });

describe("restoreHistory", () => {
  it("완료 세션: turn_end 순서대로 transcript, 마지막 결론, nextRound = 마지막 라운드+1", () => {
    const h = restoreHistory(
      [
        start,
        ts("s1", 1), te("s1", 1, "a1"), ts("s2", 1), te("s2", 1, "b1"),
        ts("s1", 2), te("s1", 2, "a2"), ts("s2", 2), te("s2", 2, "b2"),
        { type: "summary_start", slotId: "s1" },
        { type: "session_end", status: "done", result: "결론1" },
      ],
      ps,
    );
    expect(h.transcript.map((m) => `${m.slotId}:${m.round}:${m.text}`)).toEqual(["s1:1:a1", "s2:1:b1", "s1:2:a2", "s2:2:b2"]);
    expect(h.transcript[1]).toMatchObject({ label: "Codex", role: "critic" });
    expect(h.previousResult).toBe("결론1");
    expect(h.nextRound).toBe(3);
    expect(h.followups).toEqual([]);
  });

  it("미완료 턴 제외", () => {
    const h = restoreHistory([start, ts("s1", 1), te("s1", 1, "a1"), ts("s2", 1), { type: "session_end", status: "stopped" }], ps);
    expect(h.transcript).toHaveLength(1);
    expect(h.previousResult).toBeUndefined();
    expect(h.nextRound).toBe(2);
  });

  it("여러 구간: followup_start 수집, previousResult는 결과 있는 마지막 session_end", () => {
    const h = restoreHistory(
      [
        start, te("s1", 1, "a1"), te("s2", 1, "b1"), te("s1", 2, "a2"), te("s2", 2, "b2"),
        { type: "session_end", status: "done", result: "결론1" },
        { type: "followup_start", question: "q1", rounds: 1, startRound: 3 },
        te("s1", 3, "a3"), te("s2", 3, "b3"),
        { type: "session_end", status: "stopped" },
      ],
      ps,
    );
    expect(h.followups).toEqual([{ question: "q1", startRound: 3 }]);
    expect(h.previousResult).toBe("결론1");
    expect(h.nextRound).toBe(4);
  });

  it("후속 구간이 턴 없이 끝나도 라운드 번호가 겹치지 않는다", () => {
    const h = restoreHistory(
      [start, te("s1", 1, "a1"), { type: "followup_start", question: "q", rounds: 2, startRound: 2 }, { type: "session_end", status: "stopped" }],
      ps,
    );
    expect(h.nextRound).toBe(2);
  });

  it("턴이 하나도 없으면 nextRound = 1", () => {
    expect(restoreHistory([start, { type: "session_end", status: "failed" }], ps).nextRound).toBe(1);
  });

  it("directive: 앞선 turn_end 수를 position으로 복원", () => {
    const d = (text: string, round: number): SessionEvent => ({ type: "directive", text, round });
    const h = restoreHistory([start, ts("s1", 1), te("s1", 1, "a1"), d("X", 1), ts("s2", 1), te("s2", 1, "b1"), d("Y", 2)], ps);
    expect(h.directives).toEqual([{ text: "X", round: 1, position: 1 }, { text: "Y", round: 2, position: 2 }]);
    expect(h.transcript).toHaveLength(2);
    expect(h.nextRound).toBe(2);
  });

  it("결론(결과 있는 session_end)보다 앞선 지시는 concluded, 결론 없이 끝난 구간 지시는 아님", () => {
    const d = (text: string): SessionEvent => ({ type: "directive", text, round: 1 });
    const h = restoreHistory([
      start, te("s1", 1, "a1"), d("X"), te("s2", 1, "b1"), d("Y"), { type: "summary_start", slotId: "s1" }, { type: "session_end", status: "done", result: "r" },
      { type: "followup_start", question: "q", rounds: 1, startRound: 2 }, te("s1", 2, "a2"), d("Z"), { type: "session_end", status: "stopped" },
    ], ps);
    expect(h.directives).toEqual([
      { text: "X", round: 1, position: 1, concluded: true },
      { text: "Y", round: 1, position: 2, concluded: true },
      { text: "Z", round: 1, position: 3 },
    ]);
  });

  it("지시가 없으면 directives는 빈 배열", () => {
    expect(restoreHistory([start], ps).directives).toEqual([]);
  });
});

describe("interleave", () => {
  const t: Said[] = [
    { slotId: "s1", label: "A", role: "proposer", round: 1, text: "a1" },
    { slotId: "s2", label: "B", role: "critic", round: 1, text: "b1" },
    { slotId: "s1", label: "A", role: "proposer", round: 2, text: "a2" },
  ];
  const d: Directive[] = [{ text: "X", round: 1, position: 1 }, { text: "Y", round: 2, position: 3 }, { text: "Z", round: 1, position: 0 }];

  it("from 이후 발언 사이에 지시, from 이전 지시는 제외", () => {
    expect(interleave(t, d, 1)).toEqual([{ directive: "X", round: 1 }, t[1], t[2], { directive: "Y", round: 2 }]);
  });

  it("from 생략 = 전체, 같은 위치는 입력 순서 유지", () => {
    const same: Directive[] = [{ text: "P", round: 1, position: 0 }, { text: "Q", round: 1, position: 0 }];
    expect(interleave(t, same)).toEqual([{ directive: "P", round: 1 }, { directive: "Q", round: 1 }, ...t]);
  });
});
