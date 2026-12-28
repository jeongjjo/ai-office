import type { Agreement, ExecPhase, Participant, SessionStatus, StoredEvent, ToolKind } from "../server/types.ts";

type Ev<T extends StoredEvent["type"]> = Omit<Extract<StoredEvent, { type: T }>, "type" | "seq" | "ts">;
/** 실행 모드 세션 상태 (session_start.mode === "execute"일 때만 있다) */
export interface ExecView {
  phase?: ExecPhase;
  plan?: Ev<"plan_ready"> & { text: string };
  approved?: true;
  workspaceFiles?: number;
  changes?: Partial<Record<Candidate, Ev<"changes_ready"> & { seq: number }>>; // 후보별 마지막 고정 (b = 수정 1회)
  review?: Partial<Record<Candidate, Ev<"review_end">>>;
  discarded?: true;
  applySeq?: number; // 마지막 적용·되돌리기·테스트 끝 이벤트 (변경 패널·테스트 영역이 다시 읽는 신호)
  checkRun?: Ev<"checks_start">; // 진행 중인 테스트 실행 (checks_end가 오면 지움)
  fixRun?: Ev<"fix_start">; // 진행 중인 수정 1회 (fix_end나 session_end가 오면 지움)
  fix?: Ev<"fix_end">;
}
export type Candidate = "a" | "b";
/** b가 a와 같은 내용인지 (수정 1회가 아무것도 안 바꿈) */
export const fixUnchanged = (e: ExecView | undefined) => !!e?.changes?.b && e.changes.b.changesHash === e.changes.a?.changesHash;
/** 서버 defaultCandidate와 같은 규칙: 온전한 b가 고정됐고 a와 다르면 b, 아니면 a */
export const defaultCandidate = (e: ExecView | undefined): Candidate => (e?.changes?.b && !e.changes.b.partial && !fixUnchanged(e) ? "b" : "a");

/** 발언 중 도구 사용 한 건 (읽은 파일·실행한 명령·웹 검색) */
export interface ViewTool {
  callId: string;
  kind: ToolKind;
  target: string;
  state: "running" | "ok" | "fail" | "unknown"; // unknown: 끝났지만 종료 결과를 확인 못 함
  exitCode?: number;
}

export type SlotState = "idle" | "thinking" | "tool" | "writing" | "error";
export interface ViewMessage {
  slotId: string;
  // followup: 후속 질문 구분선 (slotId "", text = 질문), rounds_end: 결론으로 넘어간 사유 구분선 (text = reason)
  // retry: 재시도 구분선 (text = mode, ordinal = 재개 라운드), directive: 진행 중 사용자 지시 구분선 (text = 지시)
  // pause: 라운드마다 확인 멈춤 구분선 (text = "waiting" | "continued" | "concluded" | "ended", ordinal = 멈춘 라운드)
  round: number | "summary" | "followup" | "rounds_end" | "retry" | "directive" | "pause";
  text: string;
  done: boolean;
  ordinal?: number; // summary: 몇 번째 결론, followup: 몇 번째 후속 질문
  agreement?: Agreement; // 합의 모드 발언의 합의 표시
  // 첫 구간 1라운드의 독립 답변 (발언 시작 시점에 정한다: 첫 구간이 발언 없이 멈추면 후속 구간이 1라운드부터 순차로 돈다)
  independent?: true;
  tools?: ViewTool[];
  notice?: string; // 도구 기록을 다 못 읽었다는 안내 (Codex 실행 기록 파일)
}
export interface SessionView {
  topic: string;
  referenceDir?: string;
  participants: Participant[];
  rounds: number; // 합의 모드면 상한
  untilConsensus: boolean;
  confirmEachRound?: true; // 라운드마다 확인 세션 (첫 구간)
  paused?: { round: number }; // 라운드 끝에서 사용자 선택을 기다리는 중 (세션 상태는 running)
  independentFirst?: true; // 1라운드 독립 답변 세션
  currentRound: number;
  segment?: { index: number; startRound: number; rounds: number; untilConsensus?: true; confirmEachRound?: true }; // 진행 중/마지막 후속 구간
  slotStates: Record<string, { state: SlotState; detail?: string }>;
  messages: ViewMessage[];
  status: SessionStatus | "idle";
  result?: string;
  results?: string[]; // 결론 전부 (구간 순서). result = 마지막
  resultStale?: boolean; // 후속 구간이 시작된 뒤 새 결론이 아직 없음 (result는 직전 결론)
  error?: string;
  loadError?: string; // 세션 스트림 연결이 거부됨 (삭제된 세션·잘못된 링크)
  lastSeq: number;
  exec?: ExecView;
}

export const initialView: SessionView = {
  topic: "", participants: [], rounds: 0, untilConsensus: false, currentRound: 0, slotStates: {}, messages: [], status: "idle", lastSeq: 0,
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

/** 아직 기다리는 멈춤 구분선을 마무리한다 (결론 선택 → concluded, 중지·끊김·재시도 → ended). 계속한 구분선은 그대로 */
function closePause(messages: ViewMessage[], text: "concluded" | "ended"): ViewMessage[] {
  const i = messages.findLastIndex((m) => m.round === "pause");
  if (i < 0 || messages[i].text !== "waiting") return messages;
  const next = messages.slice();
  next[i] = { ...next[i], text };
  return next;
}

const CLEARS_PAUSE = new Set<StoredEvent["type"]>(["round_resume", "turn_start", "rounds_end", "summary_start", "session_end", "retry_start", "followup_start", "session_start"]);

export function reduceView(v: SessionView, e: StoredEvent): SessionView {
  if (e.seq <= v.lastSeq) return v;
  // 멈춤은 마지막 round_pause 뒤에 진행·종료 이벤트가 없을 때만 (리플레이로 재구성해도 같은 판정)
  const base = { ...v, lastSeq: e.seq, paused: CLEARS_PAUSE.has(e.type) ? undefined : v.paused };
  switch (e.type) {
    case "session_start":
      return { ...base, topic: e.topic, referenceDir: e.referenceDir, participants: e.participants, rounds: e.rounds, untilConsensus: !!e.untilConsensus, ...(e.confirmEachRound ? { confirmEachRound: true as const } : {}), ...(e.independentFirst ? { independentFirst: true as const } : {}), ...(e.mode === "execute" ? { exec: {} } : {}), status: "running", slotStates: allIdle(e.participants) };
    case "turn_start":
      return {
        ...base,
        currentRound: e.round,
        // 다른 슬롯은 그대로: 독립 라운드는 여러 참가자가 동시에 진행한다 (순차면 앞 발언자는 turn_end로 이미 idle)
        slotStates: { ...v.slotStates, [e.slotId]: { state: "thinking" } },
        messages: [
          ...v.messages,
          { slotId: e.slotId, round: e.round, text: "", done: false, ...(v.independentFirst && e.round === 1 && !v.segment ? { independent: true as const } : {}) },
        ],
      };
    case "summary_start":
      return {
        ...base,
        slotStates: { ...allIdle(v.participants), [e.slotId]: { state: "thinking" } },
        messages: [...v.messages, { slotId: e.slotId, round: "summary", text: "", done: false, ordinal: countOf(v, "summary") + 1 }],
      };
    case "status":
      return { ...base, slotStates: { ...v.slotStates, [e.slotId]: e.detail ? { state: e.state, detail: e.detail } : { state: e.state } } };
    // 도구 기록은 슬롯의 열린 발언에 붙인다 (열린 발언이 없으면 버림). 슬롯 상태는 status 이벤트가 맡는다
    case "tool_start":
      return { ...base, messages: patchOpen(v, e.slotId, (m) => ({ ...m, tools: [...(m.tools ?? []), { callId: e.callId, kind: e.kind, target: e.target, state: "running" }] })) };
    case "tool_end":
      return {
        ...base,
        messages: patchOpen(v, e.slotId, (m) => ({
          ...m,
          tools: m.tools?.map((t) => (t.callId === e.callId ? { ...t, state: e.ok === undefined ? "unknown" : e.ok ? "ok" : "fail", ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}) } : t)),
        })),
      };
    case "tool_notice":
      return { ...base, messages: patchOpen(v, e.slotId, (m) => ({ ...m, notice: e.message })) };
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
        messages: patchOpen(v, e.slotId, (m) => ({ ...m, text: e.text, done: true, ...(e.agreement ? { agreement: e.agreement } : {}) })),
      };
    case "session_end": {
      const messages = closePause(v.messages, "ended").map((m) =>
        m.done ? m : { ...m, done: true, text: m.round === "summary" && e.result !== undefined ? e.result : m.text },
      );
      // 오류 슬롯 표시는 유지하고 나머지만 idle
      const slotStates = Object.fromEntries(
        Object.entries(v.slotStates).map(([k, s]) => [k, s.state === "error" ? s : { state: "idle" as SlotState }]),
      );
      // 결론 없이 끝난 후속 구간(중지·실패)은 직전 결론을 유지한다
      // 수정 중 저장 실패면 fix_end 없이 끝난다 (재시작 때 interrupted로 닫힘): 진행 중으로 남기지 않는다
      return { ...base, status: e.status, ...(v.exec?.fixRun ? { exec: { ...v.exec, fixRun: undefined } } : {}), result: e.result ?? v.result, ...(e.result !== undefined ? { results: [...(v.results ?? []), e.result] } : {}), resultStale: e.result === undefined ? v.resultStale : undefined, messages, slotStates };
    }
    case "followup_start": {
      const index = countOf(v, "followup") + 1;
      return {
        ...base,
        status: "running",
        error: undefined,
        resultStale: v.result !== undefined ? true : undefined,
        segment: { index, startRound: e.startRound, rounds: e.rounds, ...(e.untilConsensus ? { untilConsensus: true as const } : {}), ...(e.confirmEachRound ? { confirmEachRound: true as const } : {}) },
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
      return { ...base, messages: [...closePause(v.messages, "concluded"), { slotId: "", round: "rounds_end", text: e.reason, done: true }] };
    case "retry_start":
      return {
        ...base,
        status: "running",
        error: undefined,
        slotStates: allIdle(v.participants),
        messages: [...closePause(v.messages, "ended"), { slotId: "", round: "retry", text: e.mode, done: true, ordinal: e.round }],
      };
    case "round_pause":
      return { ...base, paused: { round: e.round }, messages: [...v.messages, { slotId: "", round: "pause", text: "waiting", done: true, ordinal: e.round }] };
    case "round_resume": {
      const i = v.messages.findLastIndex((m) => m.round === "pause" && m.ordinal === e.round);
      if (i < 0) return base;
      const messages = v.messages.slice();
      messages[i] = { ...messages[i], text: "continued" };
      return { ...base, messages };
    }
    case "directive":
      // 열린 발언은 그대로 둔다: patchOpen은 슬롯별 마지막 미완료 메시지를 찾으므로 구분선이 끼어도 델타가 제자리에 붙는다
      return { ...base, messages: [...v.messages, { slotId: "", round: "directive", text: e.text, done: true }] };
    // ---- 실행 모드: 발언은 turn_* 그대로, 단계·계획·변경·리뷰는 exec에 ----
    case "phase":
      return { ...base, exec: { ...v.exec, phase: e.phase, ...(e.phase === "discarded" ? { discarded: true as const } : {}) } };
    case "plan_ready": {
      const { type: _t, seq: _s, ts: _ts, ...ready } = e;
      const text = v.messages.findLast((m) => m.round === 1 && m.done)?.text ?? "";
      return { ...base, exec: { ...v.exec, plan: { ...ready, text } } };
    }
    // 승인 대기(session_end)로 끝났던 세션이 다시 진행된다 (토론의 followup_start·retry_start 역할)
    case "approved":
      return { ...base, status: "running", error: undefined, exec: { ...v.exec, approved: true } };
    case "workspace_ready":
      return { ...base, exec: { ...v.exec, workspaceFiles: e.fileCount } };
    case "changes_ready": {
      const { type: _t, ts: _ts, ...changes } = e;
      return { ...base, exec: { ...v.exec, changes: { ...v.exec?.changes, [e.candidate]: changes } } };
    }
    case "review_end": {
      const { type: _t, seq: _s, ts: _ts, ...review } = e;
      return { ...base, exec: { ...v.exec, review: { ...v.exec?.review, [e.candidate]: review } } };
    }
    case "apply_end":
    case "revert_end":
      return { ...base, exec: { ...v.exec, applySeq: e.seq } };
    // 테스트 실행: 세션은 done 그대로지만 화면은 진행 중으로 (중지 버튼·SSE 유지). 끝은 checks_end + session_end
    case "checks_start": {
      const { type: _t, seq: _s, ts: _ts, ...run } = e;
      return { ...base, status: "running", error: undefined, exec: { ...v.exec, checkRun: run } };
    }
    case "checks_end":
      return { ...base, exec: { ...v.exec, checkRun: undefined, applySeq: e.seq } };
    // 수정 1회: 테스트 실행처럼 세션은 done 그대로, 화면만 진행 중으로
    case "fix_start": {
      const { type: _t, seq: _s, ts: _ts, ...run } = e;
      return { ...base, status: "running", error: undefined, exec: { ...v.exec, fixRun: run } };
    }
    case "fix_end": {
      const { type: _t, seq: _s, ts: _ts, ...fix } = e;
      return { ...base, exec: { ...v.exec, fixRun: undefined, fix, applySeq: e.seq } };
    }
  }
}
