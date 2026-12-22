import type { Participant, Role, SessionEvent } from "../types.ts";

export type Said = { slotId: string; label: string; role: Role; round: number; text: string };
export interface Followup {
  question: string;
  startRound: number;
}
/**
 * 진행 중 사용자 지시. position = 지시가 들어온 시점의 transcript 길이 (transcript[position] 앞에 온다).
 * concluded = 뒤에 결론(결과 있는 session_end)이 났다 → 결론에 반영된 것으로 보고 다음 구간에 다시 전달하지 않는다
 */
export interface Directive {
  text: string;
  round: number;
  position: number;
  concluded?: true;
}
export type DirectiveEntry = { directive: string; round: number };
export interface History {
  transcript: Said[];
  followups: Followup[];
  directives: Directive[];
  previousResult?: string;
  nextRound: number;
}

/** 저장된 이벤트로 지금까지의 토론을 복원한다. 완료된 턴(turn_end)만 기록에 넣는다. */
export function restoreHistory(events: SessionEvent[], participants: Participant[]): History {
  const bySlot = new Map(participants.map((p) => [p.slotId, p]));
  const transcript: Said[] = [];
  const followups: Followup[] = [];
  const directives: Directive[] = [];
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
    } else if (e.type === "directive") {
      directives.push({ text: e.text, round: e.round, position: transcript.length });
    } else if (e.type === "session_end" && e.result !== undefined) {
      previousResult = e.result;
      for (const d of directives) d.concluded = true;
    }
  }
  return { transcript, followups, directives, ...(previousResult !== undefined ? { previousResult } : {}), nextRound: lastRound + 1 };
}

/** transcript.slice(from)에 position >= from인 지시를 transcript[position] 앞(끝이면 맨 뒤)에 끼운다. 같은 위치는 입력 순서 */
export function interleave<T>(transcript: T[], directives: Directive[], from = 0): (T | DirectiveEntry)[] {
  const pending = directives.filter((d) => d.position >= from);
  const out: (T | DirectiveEntry)[] = [];
  const flushAt = (i: number) => {
    for (const d of pending) if (d.position === i || (i === transcript.length && d.position > i)) out.push({ directive: d.text, round: d.round });
  };
  for (let i = from; i < transcript.length; i++) {
    flushAt(i);
    out.push(transcript[i]);
  }
  flushAt(Math.max(from, transcript.length));
  return out;
}
