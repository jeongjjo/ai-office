import type { AgentAdapter, Participant, Role, SessionEvent, SessionStatus } from "../types.ts";
import { buildFallbackPrompt, buildSummaryPrompt, buildSystemPrompt, buildTurnPrompt } from "./prompts.ts";
import { pickSummarizer } from "./participants.ts";
import { consensusCap, parseAgreement } from "./consensus.ts";
import type { Followup, History, Said } from "./history.ts";
import type { RetryMode, RetryPlan } from "./retry.ts";

export interface RunSessionOptions {
  topic: string;
  participants: Participant[];
  rounds: number;
  adapters: Record<string, AgentAdapter>;
  workspaceDir: string;
  referenceDir?: string;
  signal: AbortSignal;
  emit: (e: SessionEvent) => void;
  turnTimeoutMs?: number;
  /** 후속 질문: 이전 토론 상태에서 이어간다. rounds = 이번 후속 라운드 수 */
  resume?: { question: string; history: History; resumeIds: Record<string, string> };
  /** 실패·중단 세션 재시도: plan 위치부터(resume) 또는 바로 결론(conclude). rounds·untilConsensus는 plan 값을 넘긴다 */
  retry?: { plan: RetryPlan; mode: RetryMode; history: History; resumeIds: Record<string, string> };
  /** 합의 모드: 상한은 consensusCap(rounds) (무제한=50, 그 외 10), 한 라운드 전원 [합의: 예]면 결론으로 */
  untilConsensus?: boolean;
  /** 사용자 "지금 결론 내기": 턴 사이에 확인한다 (진행 중인 발언은 끝까지) */
  shouldConclude?: () => boolean;
  /** 턴이 새 CLI 세션 id를 돌려줄 때마다 호출 (영속화용) */
  onResume?: (slotId: string, resumeId: string) => void;
}

export const DEFAULT_TURN_TIMEOUT_MS = 300_000;

type TurnResult =
  | { kind: "ok"; text: string; resumeId?: string }
  | { kind: "error"; message: string; fatal?: true }
  | { kind: "timeout" }
  | { kind: "aborted" };

class Stop extends Error {
  constructor(public status: SessionStatus) {
    super(status);
  }
}

export async function runSession(opts: RunSessionOptions): Promise<{ status: SessionStatus; result?: string }> {
  const { topic, participants, emit, signal } = opts;
  const untilConsensus = !!opts.untilConsensus;
  const rounds = untilConsensus ? consensusCap(opts.rounds) : opts.rounds;
  const consensusFlag = untilConsensus ? { untilConsensus: true as const } : {};
  const timeoutMs = opts.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const { referenceDir, resume, retry } = opts;
  const prior = resume?.history ?? retry?.history; // 이어가는 기존 기록 (후속·재시도)
  const resumeIds = new Map<string, string>(Object.entries(resume?.resumeIds ?? retry?.resumeIds ?? {}));
  const transcript: Said[] = [...(prior?.transcript ?? [])];
  const lastSpokeAt = new Map<string, number>(); // slotId → 자기 발언 직후 transcript 길이
  transcript.forEach((m, i) => lastSpokeAt.set(m.slotId, i + 1));
  const startRound = retry ? retry.plan.startRound : (resume?.history.nextRound ?? 1);
  const previousResult = prior?.previousResult;
  // 재시도: 끊긴 구간의 질문은 이미 history.followups에 들어 있다
  const followups: Followup[] = resume ? [...resume.history.followups, { question: resume.question, startRound }] : [...(retry?.history.followups ?? [])];
  const segmentQuestion = resume?.question ?? retry?.plan.question;
  const earlierFollowups = (resume?.history.followups ?? retry?.history.followups ?? []).filter(
    (f) => !(retry && f.startRound === startRound && f.question === segmentQuestion),
  );
  const from = retry && retry.mode === "resume" ? retry.plan.from : "summary";

  /** 이 슬롯이 마지막으로 발언한 라운드 뒤에 시작된 이전 후속 질문 = 중지 등으로 받지 못한 질문 */
  const unseenFollowups = (slotId: string): Followup[] => {
    const last = Math.max(0, ...transcript.filter((m) => m.slotId === slotId).map((m) => m.round));
    return earlierFollowups.filter((f) => f.startRound > last);
  };
  /** 이 구간의 후속 질문을 아직 받지 못했으면(구간 안에서 아직 발언하지 않음) 첫 턴에 질문을 준다 */
  const needsQuestion = (slotId: string) => !!segmentQuestion && !transcript.some((m) => m.slotId === slotId && m.round >= startRound);

  if (retry) {
    const at = retry.plan.from; // 결론 재시도여도 끊긴 위치를 기록한다 (구분선 표시용)
    const round = at === "summary" ? Math.max(startRound, (prior?.nextRound ?? 1) - 1) : at.round;
    // 결론 단계에서 끊겼으면 "끊긴 발언부터"여도 실제로는 결론만 다시 쓴다 → 구분선이 맞게 보이도록 conclude로 기록
    emit({ type: "retry_start", round, mode: from === "summary" ? "conclude" : "resume" });
  } else if (resume) emit({ type: "followup_start", question: resume.question, rounds, startRound, ...consensusFlag });
  else emit({ type: "session_start", topic, participants, rounds, ...(referenceDir ? { referenceDir } : {}), ...consensusFlag });

  async function runOnce(p: Participant, prompt: string, resumeId: string | undefined): Promise<TurnResult> {
    const adapter = opts.adapters[p.agentId];
    if (!adapter) return { kind: "error", message: `어댑터 없음: ${p.agentId}` };
    const turn = new AbortController();
    let timedOut = false;
    const onParentAbort = () => turn.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      turn.abort();
    }, timeoutMs);
    try {
      for await (const ev of adapter.run({
        prompt,
        systemPrompt: buildSystemPrompt(p, topic, participants, referenceDir),
        cwd: opts.workspaceDir,
        referenceDir,
        resumeId,
        mode: "discuss",
        signal: turn.signal,
      })) {
        if (signal.aborted) return { kind: "aborted" };
        if (timedOut) return { kind: "timeout" };
        if (ev.type === "status") emit({ type: "status", slotId: p.slotId, state: ev.state, ...(ev.detail ? { detail: ev.detail } : {}) });
        else if (ev.type === "text_delta") emit({ type: "text_delta", slotId: p.slotId, text: ev.text });
        else if (ev.type === "final") return { kind: "ok", text: ev.text, resumeId: ev.resumeId };
        else if (ev.type === "error") return { kind: "error", message: ev.message, ...(ev.fatal ? { fatal: true as const } : {}) };
      }
      if (signal.aborted) return { kind: "aborted" };
      if (timedOut) return { kind: "timeout" };
      return { kind: "error", message: "응답 없이 종료됨" };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  /** resume 실패 시 1회 폴백. 성공하면 텍스트를 돌려주고, 실패하면 Stop을 던진다. */
  async function speak(p: Participant, prompt: string, fallbackPrompt: () => string): Promise<string> {
    const resumeId = resumeIds.get(p.slotId);
    // 후속 구간인데 이어갈 CLI 세션이 없으면(구버전 세션 등) 맥락이 없으므로 처음부터 전체 기록을 준다
    let r = await runOnce(p, (resume || retry) && !resumeId ? fallbackPrompt() : prompt, resumeId);
    // fatal(격리 차단)은 재시도하면 차단 신호가 폴백 성공에 묻힌다 → 그대로 실패
    if (r.kind === "error" && !r.fatal && resumeId) {
      resumeIds.delete(p.slotId);
      // 실패한 resume 실행의 부분 출력에 폴백 출력이 이어 붙지 않도록 열린 발언을 비운다
      emit({ type: "text_delta", slotId: p.slotId, text: "", replace: true });
      r = await runOnce(p, fallbackPrompt(), undefined);
    }
    if (r.kind === "aborted") throw new Stop("stopped");
    if (r.kind === "timeout") return fail(p, `응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`);
    if (r.kind === "error") return fail(p, r.message);
    if (!r.text.trim()) return fail(p, "빈 응답");
    if (r.resumeId) {
      resumeIds.set(p.slotId, r.resumeId);
      opts.onResume?.(p.slotId, r.resumeId);
    }
    return r.text;
  }

  function fail(p: Participant, message: string): never {
    emit({ type: "error", slotId: p.slotId, message: `${p.label}: ${message}` });
    throw new Stop("failed");
  }

  try {
    // 재시도: 끊긴 라운드·참가자부터 (결론 재시도면 루프를 건너뛴다)
    const firstLocal = !retry ? 1 : from === "summary" ? rounds + 1 : from.round - startRound + 1;
    rounds: for (let local = firstLocal; local <= rounds; local++) {
      const round = startRound + local - 1; // 세션 전체 라운드 번호, 프롬프트는 구간 기준(local)
      const resumingRound = retry && from !== "summary" && local === firstLocal;
      let agreed = resumingRound ? from.agreed : 0;
      for (const p of resumingRound ? participants.slice(from.index) : participants) {
        if (signal.aborted) throw new Stop("stopped");
        if (opts.shouldConclude?.() && transcript.length > (prior?.transcript.length ?? 0)) {
          emit({ type: "rounds_end", reason: "user", round: transcript.at(-1)!.round });
          break rounds;
        }
        emit({ type: "turn_start", slotId: p.slotId, agentId: p.agentId, round, role: p.role });
        const since = lastSpokeAt.get(p.slotId) ?? 0;
        const newMessages = transcript.slice(since).filter((m) => m.slotId !== p.slotId);
        const followup =
          (resume && local === 1) || (retry && needsQuestion(p.slotId))
            ? { question: segmentQuestion!, previousResult, earlier: unseenFollowups(p.slotId) }
            : undefined;
        const text = await speak(
          p,
          buildTurnPrompt({ participant: p, round: local, totalRounds: rounds, topic, newMessages, followup, untilConsensus }),
          () => buildFallbackPrompt({ participant: p, round: local, totalRounds: rounds, topic, transcript, followups, previousResult, untilConsensus }),
        );
        transcript.push({ slotId: p.slotId, label: p.label, role: p.role, round, text });
        lastSpokeAt.set(p.slotId, transcript.length);
        const agreement = untilConsensus ? parseAgreement(text) : undefined;
        if (agreement?.agreed) agreed++;
        emit({ type: "turn_end", slotId: p.slotId, round, text, ...(agreement ? { agreement } : {}) });
      }
      if (untilConsensus && agreed === participants.length) {
        emit({ type: "rounds_end", reason: "consensus", round });
        break;
      }
      if (local === rounds && untilConsensus) emit({ type: "rounds_end", reason: "max", round });
    }

    if (signal.aborted) throw new Stop("stopped");
    const summarizer = pickSummarizer(participants);
    emit({ type: "summary_start", slotId: summarizer.slotId });
    const summaryPrompt = buildSummaryPrompt({ topic, transcript, followups, previousResult });
    const result = await speak(summarizer, summaryPrompt, () => summaryPrompt);
    emit({ type: "session_end", status: "done", result });
    return { status: "done", result };
  } catch (e) {
    if (!(e instanceof Stop)) {
      emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
      emit({ type: "session_end", status: "failed" });
      return { status: "failed" };
    }
    emit({ type: "session_end", status: e.status });
    return { status: e.status };
  }
}
