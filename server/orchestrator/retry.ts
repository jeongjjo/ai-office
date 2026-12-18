import type { Participant, SessionEvent } from "../types.ts";

export type RetryMode = "resume" | "conclude";

/** 실패한 구간과 다시 시작할 위치 */
export interface RetryPlan {
  startRound: number;
  rounds: number; // 이벤트에 기록된 값 (합의 모드면 상한)
  untilConsensus: boolean;
  question?: string; // 후속 구간이면 그 질문
  from: { round: number; index: number; agreed: number } | "summary";
}

/**
 * 저장된 이벤트로 재시도 위치를 계산한다. 끝난 발언(turn_end)만 믿는다:
 * 마지막 구간(session_start·followup_start) 안에서 참가자 전원이 끝내지 못한 첫 라운드의, 아직 말하지 않은 첫 참가자부터.
 * 결론 단계로 이미 넘어갔으면(summary_start·rounds_end·결론 재시도) 결론만 다시 한다.
 */
export function planRetry(events: SessionEvent[], participants: Participant[]): RetryPlan | string {
  const startIdx = events.findLastIndex((e) => e.type === "session_start" || e.type === "followup_start");
  if (startIdx < 0) return "재시도할 구간을 찾을 수 없습니다";
  const head = events[startIdx];
  const segment = events.slice(startIdx + 1);
  const base =
    head.type === "session_start"
      ? { startRound: 1, rounds: head.rounds, untilConsensus: !!head.untilConsensus }
      : head.type === "followup_start"
        ? { startRound: head.startRound, rounds: head.rounds, untilConsensus: !!head.untilConsensus, question: head.question }
        : null;
  if (!base) return "재시도할 구간을 찾을 수 없습니다";

  const toSummary = segment.some(
    (e) => e.type === "summary_start" || e.type === "rounds_end" || (e.type === "retry_start" && e.mode === "conclude"),
  );
  if (toSummary) return { ...base, from: "summary" };

  const ended = segment.filter((e): e is Extract<SessionEvent, { type: "turn_end" }> => e.type === "turn_end");
  for (let round = base.startRound; round < base.startRound + base.rounds; round++) {
    const inRound = ended.filter((e) => e.round === round);
    const done = new Set(inRound.map((e) => e.slotId));
    const index = participants.findIndex((p) => !done.has(p.slotId));
    if (index >= 0) return { ...base, from: { round, index, agreed: inRound.filter((e) => e.agreement?.agreed).length } };
  }
  return { ...base, from: "summary" };
}
