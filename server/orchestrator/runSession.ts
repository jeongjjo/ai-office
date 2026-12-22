import type { AgentAdapter, Participant, Role, SessionEvent, SessionStatus } from "../types.ts";
import { buildFallbackPrompt, buildIndependentPrompt, buildSummaryPrompt, buildSystemPrompt, buildTurnPrompt } from "./prompts.ts";
import { pickSummarizer } from "./participants.ts";
import { consensusCap, parseAgreement, UNLIMITED_ROUNDS } from "./consensus.ts";
import { interleave, type Directive, type Followup, type History, type Said } from "./history.ts";
import type { RetryMode, RetryPlan } from "./retry.ts";

export interface RunSessionOptions {
  topic: string;
  participants: Participant[];
  rounds: number;
  adapters: Record<string, AgentAdapter>;
  workspaceDir: string;
  referenceDir?: string;
  /** 세션 id → 어댑터 threadScope (로컬 LLM 대화 기록을 세션별 폴더에) */
  threadScope?: string;
  signal: AbortSignal;
  emit: (e: SessionEvent) => void;
  turnTimeoutMs?: number;
  /** 후속 질문: 이전 토론 상태에서 이어간다. rounds = 이번 후속 라운드 수 */
  resume?: { question: string; history: History; resumeIds: Record<string, string> };
  /** 실패·중단 세션 재시도: plan 위치부터(resume) 또는 바로 결론(conclude). rounds·untilConsensus는 plan 값을 넘긴다 */
  retry?: { plan: RetryPlan; mode: RetryMode; history: History; resumeIds: Record<string, string> };
  /** 1라운드 독립 답변: 1라운드(새 세션 구간)는 서로의 발언 없이 각자 답한다. 재시도·후속에도 세션 값을 넘긴다 */
  independentFirst?: boolean;
  /** 독립 라운드 동시 실행 상한 (기본 2). 1이어도 독립은 유지된다 */
  maxParallel?: number;
  /** 합의 모드: 상한은 consensusCap(rounds) (무제한=50, 그 외 10), 한 라운드 전원 [합의: 예]면 결론으로 */
  untilConsensus?: boolean;
  /** 사용자 "지금 결론 내기": 턴 사이에 확인한다 (진행 중인 발언은 끝까지) */
  shouldConclude?: () => boolean;
  /** 라운드마다 확인: 상한은 UNLIMITED_ROUNDS, 라운드가 끝날 때마다 waitAtRoundEnd로 사용자 선택을 기다린다 */
  confirmEachRound?: boolean;
  /** 라운드 끝 사용자 선택 (abort는 runSession이 signal로 따로 본다). 없으면 멈추지 않는다 */
  waitAtRoundEnd?: (round: number) => Promise<"continue" | "conclude">;
  /** 진행 중 사용자 지시 대기열을 비우고 돌려준다. 순차 턴 직전·결론 직전에만 부른다 (독립 라운드 중엔 쌓아 둔다) */
  takeDirectives?: () => string[];
  /** 턴이 새 CLI 세션 id를 돌려줄 때마다 호출 (영속화용) */
  onResume?: (slotId: string, resumeId: string) => void;
}

export const DEFAULT_TURN_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_PARALLEL = 2;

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
  const confirmEachRound = !untilConsensus && !!opts.confirmEachRound;
  const rounds = confirmEachRound ? UNLIMITED_ROUNDS : untilConsensus ? consensusCap(opts.rounds) : opts.rounds;
  const consensusFlag = untilConsensus ? { untilConsensus: true as const } : confirmEachRound ? { confirmEachRound: true as const } : {};
  const timeoutMs = opts.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const { referenceDir, resume, retry } = opts;
  const prior = resume?.history ?? retry?.history; // 이어가는 기존 기록 (후속·재시도)
  const resumeIds = new Map<string, string>(Object.entries(resume?.resumeIds ?? retry?.resumeIds ?? {}));
  const startRound = retry ? retry.plan.startRound : (resume?.history.nextRound ?? 1);
  // 세션 첫 구간이 끝난 발언 없이 멈췄으면 후속 구간이 1라운드부터 시작한다 → 그 1라운드는 후속(순차) 발언이다
  const round1IsFollowup = (prior?.followups ?? []).some((f) => f.startRound === 1) || (!!resume && startRound === 1);
  /** 기록의 1라운드가 독립 답변인지 (복원할 때 정렬·본 위치 계산용) */
  const independentFirst = !!opts.independentFirst && !round1IsFollowup;
  /** 이번 실행에서 독립 라운드를 돌릴 수 있는 구간인지: 새 세션, 또는 새 세션 구간의 재시도만 (후속 구간은 질문을 받아야 한다) */
  const independentSegment = independentFirst && !resume && (!retry || !!retry.plan.independent);
  const maxParallel = Math.max(1, opts.maxParallel ?? DEFAULT_MAX_PARALLEL);
  /** 독립 라운드 = 새 세션 구간의 1라운드 */
  const isIndependent = (round: number) => independentFirst && round === 1;
  const order = new Map(participants.map((p, i) => [p.slotId, i]));
  const byOrder = (a: Said, b: Said) => (order.get(a.slotId) ?? 0) - (order.get(b.slotId) ?? 0);
  const transcript: Said[] = [...(prior?.transcript ?? [])];
  // 독립 라운드 발언은 이벤트에 완료 순서로 남는다 → 참가자 순서로 정렬해 공개한다 (라이브와 같은 기록)
  if (independentFirst) transcript.splice(0, transcript.length, ...transcript.filter((m) => m.round === 1).sort(byOrder), ...transcript.filter((m) => m.round !== 1));
  const lastSpokeAt = new Map<string, number>(); // slotId → 자기 발언 직후 transcript 길이 (그 뒤 발언을 다음 프롬프트로 받는다)
  // 독립 라운드는 서로 못 봤으므로 "본 위치"를 라운드 시작점(0)으로 둔다 → 2라운드에 상대 1라운드 발언이 모두 간다
  transcript.forEach((m, i) => lastSpokeAt.set(m.slotId, isIndependent(m.round) ? 0 : i + 1));
  const previousResult = prior?.previousResult;
  /** 지금까지의 사용자 지시 (기록 복원분 + 이번 실행). 각자 마지막 발언 위치 이후 것만 다음 턴에 받는다 */
  const directives: Directive[] = [...(prior?.directives ?? [])];
  /** 대기 지시를 이벤트로 남기고 현재 위치(transcript 길이)에 둔다 */
  const flushDirectives = (round: number) => {
    for (const text of opts.takeDirectives?.() ?? []) {
      emit({ type: "directive", text, round });
      directives.push({ text, round, position: transcript.length });
    }
  };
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
  else emit({ type: "session_start", topic, participants, rounds, ...(referenceDir ? { referenceDir } : {}), ...consensusFlag, ...(independentFirst ? { independentFirst: true as const } : {}) });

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
        ...(opts.threadScope ? { threadScope: opts.threadScope } : {}),
        mode: "discuss",
        signal: turn.signal,
      })) {
        if (signal.aborted) return { kind: "aborted" };
        if (timedOut) return { kind: "timeout" };
        if (ev.type === "status") emit({ type: "status", slotId: p.slotId, state: ev.state, ...(ev.detail ? { detail: ev.detail } : {}) });
        else if (ev.type === "tool_start" || ev.type === "tool_end" || ev.type === "tool_notice") emit({ ...ev, slotId: p.slotId });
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

  /**
   * 독립 라운드: 서로의 발언 없이 동시에 최대 maxParallel명. 한 명이 실패하면 새 발언은 시작하지 않고
   * 돌고 있는 발언은 끝까지 기다린다(끝난 발언은 turn_end로 남아 재시도 때 다시 돌지 않는다).
   */
  async function runIndependent(list: Participant[], round: number) {
    const done: Said[] = [];
    let failure: unknown = null;
    let next = 0;
    const worker = async () => {
      while (failure === null && next < list.length) {
        if (signal.aborted) {
          failure = new Stop("stopped");
          break;
        }
        const p = list[next++];
        emit({ type: "turn_start", slotId: p.slotId, agentId: p.agentId, round, role: p.role });
        const prompt = buildIndependentPrompt({ participant: p, totalRounds: rounds, topic, untilConsensus, confirmEachRound });
        try {
          const text = await speak(p, prompt, () => prompt);
          done.push({ slotId: p.slotId, label: p.label, role: p.role, round, text });
          emit({ type: "turn_end", slotId: p.slotId, round, text });
        } catch (e) {
          failure ??= e;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(maxParallel, list.length) }, worker));
    if (signal.aborted) throw new Stop("stopped");
    if (failure !== null) throw failure;
    // 재시도면 앞서 끝난 1라운드 발언이 이미 있다 → 합쳐서 참가자 순서로
    const earlier = transcript.filter((m) => m.round === round);
    const rest = transcript.filter((m) => m.round !== round);
    transcript.splice(0, transcript.length, ...[...earlier, ...done].sort(byOrder), ...rest);
    for (const p of participants) lastSpokeAt.set(p.slotId, 0);
  }

  /** 사용자 선택을 기다린다. abort되면 Stop(stopped) */
  function waitDecision(round: number): Promise<"continue" | "conclude"> {
    if (signal.aborted) return Promise.reject(new Stop("stopped"));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Stop("stopped"));
      signal.addEventListener("abort", onAbort, { once: true });
      opts.waitAtRoundEnd!(round).then(
        (a) => { signal.removeEventListener("abort", onAbort); resolve(a); },
        (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
      );
    });
  }

  /**
   * 라운드마다 확인: 라운드가 끝나면 멈추고 선택을 기다린다. "conclude"면 결론으로 넘어가야 한다.
   * 상한 라운드 뒤엔 멈추지 않고 max로 끝낸다. 마지막 발언 중 결론 요청이 왔으면 멈추지 않고 결론.
   */
  async function afterRound(round: number, local: number): Promise<"next" | "conclude"> {
    if (!confirmEachRound) return "next";
    if (local >= rounds) {
      emit({ type: "rounds_end", reason: "max", round });
      return "conclude";
    }
    if (signal.aborted) throw new Stop("stopped");
    if (opts.shouldConclude?.()) {
      emit({ type: "rounds_end", reason: "user", round });
      return "conclude";
    }
    if (!opts.waitAtRoundEnd) return "next";
    emit({ type: "round_pause", round });
    // 멈춘 사이 결론 요청(지금 결론 내기)이 오면 매니저가 conclude로 푼다
    const action = await waitDecision(round);
    if (action === "conclude") {
      emit({ type: "rounds_end", reason: "user", round });
      return "conclude";
    }
    emit({ type: "round_resume", round });
    return "next";
  }

  try {
    // 재시도: 끊긴 라운드·참가자부터 (결론 재시도면 루프를 건너뛴다)
    const firstLocal = !retry ? 1 : from === "summary" ? rounds + 1 : from.round - startRound + 1;
    rounds: for (let local = firstLocal; local <= rounds; local++) {
      const round = startRound + local - 1; // 세션 전체 라운드 번호, 프롬프트는 구간 기준(local)
      const resumingRound = retry && from !== "summary" && local === firstLocal;
      if (independentSegment && isIndependent(round)) {
        const pending = resumingRound ? from.pending : undefined;
        await runIndependent(pending ? participants.filter((p) => pending.includes(p.slotId)) : resumingRound ? participants.slice(from.index) : participants, round);
        if ((await afterRound(round, local)) === "conclude") break;
        continue;
      }
      let agreed = resumingRound ? from.agreed : 0;
      for (const p of resumingRound ? participants.slice(from.index) : participants) {
        if (signal.aborted) throw new Stop("stopped");
        if (opts.shouldConclude?.() && transcript.length > (prior?.transcript.length ?? 0)) {
          emit({ type: "rounds_end", reason: "user", round: transcript.at(-1)!.round });
          break rounds;
        }
        flushDirectives(round);
        emit({ type: "turn_start", slotId: p.slotId, agentId: p.agentId, round, role: p.role });
        const since = lastSpokeAt.get(p.slotId) ?? 0;
        // 결론이 난 구간의 지시는 이미 결론에 반영됐다 → 후속 구간에 "우선 반영"으로 다시 보내지 않는다
        const newMessages = interleave(transcript, directives.filter((d) => !d.concluded), since).filter((m) => !("slotId" in m) || m.slotId !== p.slotId);
        const followup =
          (resume && local === 1) || (retry && needsQuestion(p.slotId))
            ? { question: segmentQuestion!, previousResult, earlier: unseenFollowups(p.slotId) }
            : undefined;
        const text = await speak(
          p,
          buildTurnPrompt({ participant: p, round: local, totalRounds: rounds, topic, newMessages, followup, untilConsensus, confirmEachRound }),
          () => buildFallbackPrompt({ participant: p, round: local, totalRounds: rounds, topic, transcript, followups, previousResult, untilConsensus, confirmEachRound, directives }),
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
      if ((await afterRound(round, local)) === "conclude") break;
    }

    if (signal.aborted) throw new Stop("stopped");
    const summarizer = pickSummarizer(participants);
    // 마지막 턴 중에 온 지시는 결론에만 반영된다. flush와 summary_start 사이에 await를 두지 말 것:
    // SessionManager가 summary_start에서 지시 접수를 닫으므로 그 사이에 들어온 지시는 유실된다
    flushDirectives(transcript.at(-1)?.round ?? startRound);
    emit({ type: "summary_start", slotId: summarizer.slotId });
    const summaryPrompt = buildSummaryPrompt({ topic, transcript, followups, previousResult, directives });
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
