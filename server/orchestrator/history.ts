import type { Participant, Role, SessionEvent } from "../types.ts";

export type Said = { slotId: string; label: string; role: Role; round: number; text: string };
export interface Followup {
  question: string;
  startRound: number;
}
export interface History {
  transcript: Said[];
  followups: Followup[];
  previousResult?: string;
  nextRound: number;
}

/** 저장된 이벤트로 지금까지의 토론을 복원한다. 완료된 턴(turn_end)만 기록에 넣는다. */
export function restoreHistory(events: SessionEvent[], participants: Participant[]): History {
  const bySlot = new Map(participants.map((p) => [p.slotId, p]));
  const transcript: Said[] = [];
  const followups: Followup[] = [];
  let previousResult: string | undefined;
  let lastRound = 0;
  for (const e of events) {
    if (e.type === "turn_end") {
      const p = bySlot.get(e.slotId);
      transcript.push({ slotId: e.slotId, label: p?.label ?? e.slotId, role: p?.role ?? "free", round: e.round, text: e.text });
      lastRound = Math.max(lastRound, e.round);
    } else if (e.type === "followup_start") {
      followups.push({ question: e.question, startRound: e.startRound });
      lastRound = Math.max(lastRound, e.startRound - 1);
    } else if (e.type === "session_end" && e.result !== undefined) {
      previousResult = e.result;
    }
  }
  return { transcript, followups, ...(previousResult !== undefined ? { previousResult } : {}), nextRound: lastRound + 1 };
}
