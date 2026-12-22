import type { Participant, SessionEvent } from "../types.ts";

export type RetryMode = "resume" | "conclude";

/** 실패한 구간과 다시 시작할 위치 */
export interface RetryPlan {
  startRound: number;
  rounds: number; // 이벤트에 기록된 값 (합의 모드면 상한)
  untilConsensus: boolean;
  confirmEachRound?: true; // 라운드마다 확인 구간 (재시도도 라운드마다 멈춘다)
  question?: string; // 후속 구간이면 그 질문
  independent?: true; // 새 세션 구간이고 1라운드 독립 답변 세션
  /** pending: 독립 1라운드에서 아직 끝나지 않은 참가자 (그 참가자들만 다시 돈다. index는 첫 미완료) */
  from: { round: number; index: number; agreed: number; pending?: string[] } | "summary";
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
  const confirm = (head.type === "session_start" || head.type === "followup_start") && head.confirmEachRound ? { confirmEachRound: true as const } : {};
  const base: Omit<RetryPlan, "from"> | null =
    head.type === "session_start"
      ? { startRound: 1, rounds: head.rounds, untilConsensus: !!head.untilConsensus, ...confirm, ...(head.independentFirst ? { independent: true as const } : {}) }
      : head.type === "followup_start"
        ? { startRound: head.startRound, rounds: head.rounds, untilConsensus: !!head.untilConsensus, ...confirm, question: head.question }
        : null;
  if (!base) return "재시도할 구간을 찾을 수 없습니다";

  // 마지막 구간이 이미 결론까지 끝났는데 실패·중단 상태라면, 그 뒤 후속 질문이 저장되기 전에 끊긴 것이다.
  // 여기서 결론을 다시 쓰면 기존 결론을 덮어쓰고 질문은 조용히 사라진다 → 재시도하지 않는다
  if (segment.some((e) => e.type === "session_end" && e.status === "done")) return "이미 결론이 난 구간입니다. 후속 질문을 다시 보내세요";

  const toSummary = segment.some(
    (e) => e.type === "summary_start" || e.type === "rounds_end" || (e.type === "retry_start" && e.mode === "conclude"),
  );
  if (toSummary) return { ...base, from: "summary" };

  const ended = segment.filter((e): e is Extract<SessionEvent, { type: "turn_end" }> => e.type === "turn_end");
  for (let round = base.startRound; round < base.startRound + base.rounds; round++) {
    const inRound = ended.filter((e) => e.round === round);
    const done = new Set(inRound.map((e) => e.slotId));
    const index = participants.findIndex((p) => !done.has(p.slotId));
    if (index >= 0 && base.independent && round === 1) {
      // 독립 라운드는 순서가 없다: 끝난 참가자를 건너뛰고 미완료만 다시 돈다 (인덱스부터 재개하면 끝난 참가자도 다시 돈다)
      const pending = participants.filter((p) => !done.has(p.slotId)).map((p) => p.slotId);
      return { ...base, from: { round, index, agreed: 0, pending } };
    }
    if (index >= 0) return { ...base, from: { round, index, agreed: inRound.filter((e) => e.agreement?.agreed).length } };
  }
  return { ...base, from: "summary" };
}
