import type { Participant, SessionStatus, StoredEvent } from "../server/types.ts";

export type SlotState = "idle" | "thinking" | "tool" | "writing" | "error";
export interface ViewMessage {
  slotId: string;
  round: number | "summary" | "followup"; // followup: 후속 질문 구분선 (slotId "", text = 질문)
  text: string;
  done: boolean;
  ordinal?: number; // summary: 몇 번째 결론, followup: 몇 번째 후속 질문
}
export interface SessionView {
  topic: string;
  referenceDir?: string;
  participants: Participant[];
  rounds: number;
  currentRound: number;
  segment?: { index: number; startRound: number; rounds: number }; // 진행 중/마지막 후속 구간
  slotStates: Record<string, { state: SlotState; detail?: string }>;
  messages: ViewMessage[];
  status: SessionStatus | "idle";
  result?: string;
  error?: string;
  lastSeq: number;
}

export const initialView: SessionView = {
  topic: "", participants: [], rounds: 0, currentRound: 0, slotStates: {}, messages: [], status: "idle", lastSeq: 0,
};

const countOf = (v: SessionView, round: ViewMessage["round"]) => v.messages.filter((m) => m.round === round).length;

const allIdle = (ps: Participant[]) => Object.fromEntries(ps.map((p) => [p.slotId, { state: "idle" as SlotState }]));

/** 진행 중(done=false) 마지막 메시지를 고친다 */
function patchOpen(v: SessionView, slotId: string, fn: (m: ViewMessage) => ViewMessage): ViewMessage[] {
  const i = v.messages.findLastIndex((m) => m.slotId === slotId && !m.done);
  if (i < 0) return v.messages;
  const next = v.messages.slice();
  next[i] = fn(next[i]);
  return next;
}

export function reduceView(v: SessionView, e: StoredEvent): SessionView {
  if (e.seq <= v.lastSeq) return v;
  const base = { ...v, lastSeq: e.seq };
  switch (e.type) {
    case "session_start":
      return { ...base, topic: e.topic, referenceDir: e.referenceDir, participants: e.participants, rounds: e.rounds, status: "running", slotStates: allIdle(e.participants) };
    case "turn_start":
      return {
        ...base,
        currentRound: e.round,
        slotStates: { ...allIdle(v.participants), [e.slotId]: { state: "thinking" } },
        messages: [...v.messages, { slotId: e.slotId, round: e.round, text: "", done: false }],
      };
    case "summary_start":
      return {
        ...base,
        slotStates: { ...allIdle(v.participants), [e.slotId]: { state: "thinking" } },
        messages: [...v.messages, { slotId: e.slotId, round: "summary", text: "", done: false, ordinal: countOf(v, "summary") + 1 }],
      };
    case "status":
      return { ...base, slotStates: { ...v.slotStates, [e.slotId]: e.detail ? { state: e.state, detail: e.detail } : { state: e.state } } };
    case "text_delta":
      return {
        ...base,
        slotStates: { ...v.slotStates, [e.slotId]: { state: "writing" } },
        messages: patchOpen(v, e.slotId, (m) => ({ ...m, text: e.replace ? e.text : m.text + e.text })),
      };
    case "turn_end":
      return {
        ...base,
        slotStates: { ...v.slotStates, [e.slotId]: { state: "idle" } },
        messages: patchOpen(v, e.slotId, (m) => ({ ...m, text: e.text, done: true })),
      };
    case "session_end": {
      const messages = v.messages.map((m) =>
        m.done ? m : { ...m, done: true, text: m.round === "summary" && e.result !== undefined ? e.result : m.text },
      );
      // 오류 슬롯 표시는 유지하고 나머지만 idle
      const slotStates = Object.fromEntries(
        Object.entries(v.slotStates).map(([k, s]) => [k, s.state === "error" ? s : { state: "idle" as SlotState }]),
      );
      // 결론 없이 끝난 후속 구간(중지·실패)은 직전 결론을 유지한다
      return { ...base, status: e.status, result: e.result ?? v.result, messages, slotStates };
    }
    case "followup_start": {
      const index = countOf(v, "followup") + 1;
      return {
        ...base,
        status: "running",
        error: undefined,
        segment: { index, startRound: e.startRound, rounds: e.rounds },
        slotStates: allIdle(v.participants),
        messages: [...v.messages, { slotId: "", round: "followup", text: e.question, done: true, ordinal: index }],
      };
    }
    case "error":
      return {
        ...base,
        error: e.message,
        slotStates: e.slotId ? { ...v.slotStates, [e.slotId]: { state: "error" } } : v.slotStates,
      };
    case "rounds_end":
      return base; // Task 4에서 구분선 처리
  }
}
