import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { AgentAdapter, AgentConfig, ApplyPreview, ChecksPreview, CreateExecutionInput, ExecFile, CreateSessionInput, FollowupInput, SessionEvent, SessionMeta, SessionRecord, SessionStatus, StoredEvent } from "./types.ts";
import { approvePlan, StaleApprovalError, transition } from "./execution/approval.ts";
import type { IntegrityEntry } from "./execution/manifest.ts";
import { executionPaths, realish, resolveStorageRoot, StorageRootError, within } from "./execution/storage.ts";
import { removeWorkspace } from "./execution/workspace.ts";
import { CANDIDATES, type CandidateName, DEFAULT_IMPLEMENT_TIMEOUT_MS, defaultCandidate, isDiscarded, isSavedChanges, isIntegrityList, planOf, readRunJson, runFix, runImplementation, runPlanning } from "./execution/flow.ts";
import { applyCandidate, readJournal, revertApply, ApplyStoppedError, type RevertResult } from "./execution/apply.ts";
import { checkApply, ApplyConflictError } from "./execution/applyCheck.ts";
import { rescanChanges, type Change } from "./execution/changes.ts";
import { expectedFiles, isOutOfPlan } from "./execution/prompts.ts";
import { DEFAULT_TURN_TIMEOUT_MS } from "./orchestrator/runSession.ts";
import { THREAD_ID } from "./agents/openaiCompat.ts";
import type { SessionStore } from "./store/sessionStore.ts";
import { assignSlots } from "./orchestrator/participants.ts";
import { runSession, type RunSessionOptions } from "./orchestrator/runSession.ts";
import { restoreHistory } from "./orchestrator/history.ts";
import { prepareCheckCopy, removeCheckRun, type VerifiedCheckCopy } from "./execution/check/copy.ts";
import { selfCheck } from "./execution/check/selfCheck.ts";
import { DEFAULT_LIMITS, readLogTail, runCheck, TAIL_BYTES, type CheckResult } from "./execution/check/run.ts";
import { reapCheckRun, reapStaleChecks, type StaleResult } from "./execution/check/stale.ts";
import { checkState, detectScripts, fixTargets, openRuns, policyHintOf, type CheckScript } from "./execution/check/status.ts";
import { planRetry, type RetryMode } from "./orchestrator/retry.ts";

export class BusyError extends Error {
  constructor() {
    super("이미 진행 중인 세션이 있습니다");
  }
}

/** 삭제가 중간에 실패한 세션: 파일 일부가 이미 없어서 다시 삭제만 허용한다 */
export class DeletePendingError extends BusyError {
  constructor() {
    super();
    this.message = "삭제가 끝나지 않은 세션입니다. 다시 삭제하세요";
  }
}

export class NotFoundError extends Error {
  constructor() {
    super("세션 없음");
  }
}

/** 재시도할 수 없는 세션 (실패·중단이 아니거나 재개 위치를 못 찾음) */
export class RetryNotAllowedError extends Error {}

/** 실행 세션 상태가 그 요청을 받을 수 없다 (승인 대기 아님·이미 승인·이미 폐기·토론용 경로 등) → 409 */
export class ExecStateError extends Error {}

type Runner = (io: { signal: AbortSignal; emit: (e: SessionEvent) => void; onResume: (slotId: string, resumeId: string) => void }) => Promise<{ status: SessionStatus; result?: string }>;

/** 적용 요청에 필요한 확인이 빠짐 (HTTP 400) */
export class ApplyInputError extends Error {}
/** 끝나지 않은 적용·되돌리기 기록이 있어 세션을 지울 수 없음 (HTTP 409, 복구 자료 보호) */
export class ApplyPendingError extends Error {}

/** 테스트 실행 불가 (격리 자가 점검 실패·재시작 정리 실패·macOS 아님) → 503 */
export class ChecksUnavailableError extends Error {}
/** 의존성 차단 → 409 + reasons */
export class ChecksDepsError extends Error {
  constructor(readonly reasons: string[]) {
    super(`의존성 때문에 테스트를 실행할 수 없습니다: ${reasons.slice(0, 5).join(", ")}${reasons.length > 5 ? ` 외 ${reasons.length - 5}개` : ""}`);
  }
}

export class ShuttingDownError extends Error {
  constructor() {
    super("서버가 종료 중입니다");
  }
}

type Listener = { onEvent: (e: StoredEvent) => void; onEnd?: () => void };

interface Running {
  id: string;
  controller: AbortController;
  listeners: Set<Listener>;
  pipe: Promise<void>; // 이벤트 저장·전파 순서를 보장하는 체인
  lastSeq: number;
  partial: Map<string, string>; // 진행 중 발언의 누적 텍스트, 슬롯별 (독립 라운드는 동시에 여럿, 재접속 복원용)
  done: Promise<void>; // 점유 시점부터 최종 저장(또는 준비 실패)까지 — shutdown이 이것을 기다린다
  settle: () => void;
  interrupted: boolean;
  concludeRequested: boolean; // 사용자 "지금 결론 내기" — runSession이 턴 사이에 확인
  directives: string[]; // 진행 중 사용자 지시 대기열 — runSession이 순차 턴 직전·결론 직전에 꺼낸다
  summarizing: boolean; // summary_start를 냈다 → 지시 접수를 닫는다 (emit 시점에 동기로 세운다)
  /** 라운드마다 확인: 라운드 끝에서 선택을 기다리는 중 (round = 멈춘 라운드, 예전 화면의 계속을 가려낸다) */
  paused: { round: number; resolve: (action: "continue" | "conclude") => void } | null;
  execute?: true; // 실행 모드: 결론 요청·지시·다음 라운드를 받지 않는다
  /** 테스트 실행의 자손 정리 실패: 자리·사본을 쥔 채 남는다. 중지(stop)가 정리를 다시 시도한다 */
  heldCheck?: { root: string; runId: string; retrying: boolean };
  fix?: true; // 수정 1회: 저장 실패로 끝나도 done으로 닫는다 (failed면 applyContext가 a까지 막는다)
  storageFailed: boolean; // 필수 이벤트(발언·질문 등) 저장 실패 → 기록이 빠진 채 done으로 끝내지 않는다 // 서버 종료로 끊긴 경우 (사용자 중지와 구분)
}

export class SessionManager {
  private running: Running | null = null;
  private closing = false; // shutdown 시작 후 새 실행 거부 (shutdown은 처음 잡은 실행만 기다리므로)
  private deleting = new Set<string>(); // 삭제 중인 세션: 후속 질문·재시도·구독·보관을 막는다
  /** 재시작 정리 실패 사유: 있으면 다음 재시작까지 테스트 실행만 전역으로 막는다(사용자 결정 2026-12-24, 남은 프로세스가 어느 실행 것인지 확실치 않음) */
  private checksBlocked: string | null = null;
  private uncleanChecks = new Set<string>(); // 재시작 정리에 실패한 세션 id: 삭제 거부 (남은 프로세스가 사본을 쓰는 중일 수 있음)

  constructor(
    private deps: {
      store: SessionStore;
      /** 에이전트 목록·어댑터 (등록·수정으로 바뀔 수 있어 실행할 때마다 조회한다) */
      agents: { configs(): AgentConfig[]; adapters(): Record<string, AgentAdapter> };
      workspaceRoot: string;
      threadsDir?: string; // 로컬 LLM 대화 기록 폴더 (삭제 때 함께 지운다)
      turnTimeoutMs?: number;
      maxParallelTurns?: number; // 독립 라운드 동시 실행 상한 (기본 2)
      /** 실행 모드 외부 저장 루트 (없으면 COMM_EXEC_ROOT·기본값). 원본·comm과 겹치면 시작 거부 */
      execRoot?: string;
      /** 세션 기록 폴더: 실행 원본 안에 있으면 거부 (기록 저장이 원본 해시를 바꿔 승인이 항상 무효) */
      sessionsDir?: string;
      implementTimeoutMs?: number; // 구현자 턴 (기본 30분)
    },
  ) {}

  runningId(): string | null {
    return this.running?.id ?? null;
  }

  partialText(id: string): string {
    return this.running?.id === id ? [...this.running.partial.values()].join("") : "";
  }

  private occupy(id: string): Running {
    // await 전에 자리를 잡아 동시 요청의 이중 시작을 막는다
    // done은 준비 단계(디렉터리·저장소 작업) 중 shutdown이 와도 기다릴 수 있도록 점유 시점에 만든다
    let settle!: () => void;
    const done = new Promise<void>((r) => (settle = r));
    const run: Running = {
      id, controller: new AbortController(), listeners: new Set(), pipe: Promise.resolve(),
      lastSeq: 0, partial: new Map(), done, settle, interrupted: false, storageFailed: false, concludeRequested: false,
      directives: [], summarizing: false, paused: null,
    };
    this.running = run;
    return run;
  }

  async start(input: CreateSessionInput): Promise<{ id: string }> {
    if (this.closing) throw new ShuttingDownError();
    if (this.running) throw new BusyError();
    const participants = assignSlots(input.participants, this.deps.agents.configs());
    const id = nanoid(10);
    const workspaceDir = join(this.deps.workspaceRoot, id);
    const run = this.occupy(id);
    try {
      await mkdir(workspaceDir, { recursive: true });
      await this.deps.store.create({
        id, topic: input.topic, participants, rounds: input.rounds, status: "running", createdAt: new Date().toISOString(),
        ...(input.untilConsensus ? { untilConsensus: true } : {}),
        ...(input.confirmEachRound ? { confirmEachRound: true } : {}),
        ...(input.independentFirst ? { independentFirst: true } : {}),
        ...(input.referenceDir ? { referenceDir: input.referenceDir } : {}),
        ...(input.referencePin ? { referencePin: input.referencePin } : {}),
      });
    } catch (e) {
      this.release(run);
      throw e;
    }
    this.launchDiscussion(run, {
      topic: input.topic, participants, rounds: input.rounds, untilConsensus: input.untilConsensus, confirmEachRound: input.confirmEachRound,
      workspaceDir, referenceDir: input.referenceDir,
      independentFirst: !!input.independentFirst,
    });
    return { id };
  }

  /** 끝난 세션에 후속 질문: 저장된 기록·resumeId로 같은 세션을 이어간다 */
  async continue(id: string, input: FollowupInput): Promise<{ id: string }> {
    if (this.closing) throw new ShuttingDownError();
    if (this.running || this.deleting.has(id)) throw new BusyError();
    const run = this.occupy(id);
    try {
      const rec = await this.deps.store.get(id);
      if (!rec) throw new NotFoundError();
      if (rec.meta.status === "running") throw new BusyError();
      if (rec.meta.deletePending) throw new DeletePendingError();
      if (rec.meta.mode === "execute") throw new ExecStateError("실행 세션에는 후속 질문을 보낼 수 없습니다");
      const { meta } = rec;
      const history = restoreHistory(rec.events, meta.participants);
      const workspaceDir = join(this.deps.workspaceRoot, id);
      await mkdir(workspaceDir, { recursive: true });
      await this.deps.store.reopen(id);
      this.launchDiscussion(run, {
        topic: meta.topic, participants: meta.participants, rounds: input.rounds, untilConsensus: input.untilConsensus, confirmEachRound: input.confirmEachRound,
        workspaceDir, referenceDir: meta.referenceDir, independentFirst: !!meta.independentFirst,
        resume: { question: input.question, history, resumeIds: { ...meta.resumeIds } },
      });
    } catch (e) {
      this.release(run);
      throw e;
    }
    return { id };
  }

  /**
   * 실패·중단 세션 재시도: 끊긴 발언부터(resume) 또는 여기까지로 결론(conclude).
   * 재개 위치는 저장된 이벤트로 계산한다(planRetry) → 서버 재시작 뒤에도 기록만으로 이어간다.
   */
  async retry(id: string, mode: RetryMode): Promise<{ id: string }> {
    if (this.closing) throw new ShuttingDownError();
    if (this.running || this.deleting.has(id)) throw new BusyError();
    const run = this.occupy(id);
    try {
      const rec = await this.deps.store.get(id);
      if (!rec) throw new NotFoundError();
      const { meta } = rec;
      if (meta.status === "running") throw new BusyError();
      if (meta.deletePending) throw new DeletePendingError();
      if (meta.mode === "execute") throw new ExecStateError("실행 세션은 재시도할 수 없습니다 (구현 재개는 범위 밖)");
      if (meta.status !== "failed" && meta.status !== "interrupted") throw new RetryNotAllowedError("실패하거나 중단된 세션만 재시도할 수 있습니다");
      const plan = planRetry(rec.events, meta.participants);
      if (typeof plan === "string") throw new RetryNotAllowedError(plan);
      const history = restoreHistory(rec.events, meta.participants);
      const workspaceDir = join(this.deps.workspaceRoot, id);
      await mkdir(workspaceDir, { recursive: true });
      await this.deps.store.reopen(id);
      this.launchDiscussion(run, {
        topic: meta.topic, participants: meta.participants, rounds: plan.rounds, untilConsensus: plan.untilConsensus, confirmEachRound: !!plan.confirmEachRound,
        workspaceDir, referenceDir: meta.referenceDir, independentFirst: !!meta.independentFirst,
        retry: { plan, mode, history, resumeIds: { ...meta.resumeIds } },
      });
    } catch (e) {
      this.release(run);
      throw e;
    }
    return { id };
  }

  private adaptersAndConfigs() {
    return { adapters: this.deps.agents.adapters(), configs: this.deps.agents.configs() };
  }

  /**
   * 실행 모드 시작: 계획 단계만 돌리고 awaiting_approval로 끝난다(실행 자리를 놓음).
   * 저장 루트가 원본·comm과 겹치거나 세션 기록 폴더가 원본 안이면 StorageRootError (HTTP 400).
   */
  async startExecution(input: CreateExecutionInput): Promise<{ id: string }> {
    if (this.closing) throw new ShuttingDownError();
    if (this.running) throw new BusyError();
    const id = nanoid(10);
    const run = this.occupy(id);
    run.execute = true;
    let prep: Awaited<ReturnType<SessionManager["createExecutionRecord"]>>;
    try {
      prep = await this.createExecutionRecord(id, input);
    } catch (e) {
      this.release(run);
      throw e;
    }
    this.launchPlanning(run, prep);
    return { id };
  }

  /** 실행 세션 기록만 만든다 (자리는 호출자가 잡음). 계획 입력(requirement·conclusion)은 meta에 스냅샷 */
  private async createExecutionRecord(id: string, input: CreateExecutionInput) {
    const projectDir = realpathSync(input.projectDir);
    const root = resolveStorageRoot({ root: this.deps.execRoot }, projectDir);
    if (this.deps.sessionsDir && within(projectDir, realish(this.deps.sessionsDir))) {
      throw new StorageRootError("세션 기록 폴더가 이 폴더 안에 있어 원본으로 쓸 수 없습니다 (comm 저장소 자신 또는 그 상위)");
    }
    const { adapters, configs } = this.adaptersAndConfigs();
    const participants = assignSlots([{ agentId: input.implementer, role: "proposer" }, { agentId: input.reviewer, role: "critic" }], configs);
    const workspaceDir = join(this.deps.workspaceRoot, id); // 계획 작성자 cwd (원본은 참고 폴더로만 읽음)
    const topic = input.requirement || "토론 결론 기반 구현";
    await mkdir(workspaceDir, { recursive: true });
    await this.deps.store.create({
      id, topic, participants, rounds: 1, status: "running", createdAt: new Date().toISOString(), referenceDir: projectDir, mode: "execute",
      execution: {
        projectDir, root, requirement: input.requirement, ...(input.conclusion ? { conclusion: input.conclusion } : {}),
        ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
      },
    });
    return { id, root, projectDir, requirement: input.requirement, conclusion: input.conclusion, participants, adapters, configs, topic, workspaceDir };
  }

  private launchPlanning(run: Running, prep: Awaited<ReturnType<SessionManager["createExecutionRecord"]>>) {
    run.execute = true;
    this.launch(run, (io) => runPlanning({ ...prep, timeoutMs: this.deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS }, io));
  }

  /**
   * 다시 계획: 저장된 입력으로 새 세션 기록을 먼저 만들고, 그 뒤에 기존 계획을 거부한다 (생성이 실패하면 기존 계획은 승인 대기 그대로).
   * 기존 세션 자리를 쥔 채로 진행하고, 놓는 즉시(await 없이) 새 세션 자리를 잡아 다른 시작이 끼지 못한다.
   * 이미 끝난 세션(중단·실패·중지·완료)은 기록을 건드리지 않고 새 세션만 만든다: 사본 준비 중 서버가 꺼진 interrupted 세션은
   * 재승인·재시도가 안 되므로 이것이 유일한 재시작 경로다.
   */
  async replan(id: string): Promise<{ id: string }> {
    const { run, rec, exec } = await this.occupyExecution(id);
    let prep: Awaited<ReturnType<SessionManager["createExecutionRecord"]>>;
    try {
      const pending = rec.meta.status === "awaiting_approval";
      if (pending) this.assertPending(rec);
      else if (rec.meta.status === "running") throw new ExecStateError("진행 중인 세션입니다");
      const [impl, rev] = rec.meta.participants;
      prep = await this.createExecutionRecord(nanoid(10), {
        requirement: exec.requirement ?? rec.meta.topic, projectDir: exec.projectDir, implementer: impl!.agentId, reviewer: rev!.agentId,
        ...(exec.conclusion ? { conclusion: exec.conclusion } : {}), ...(exec.fromSessionId ? { fromSessionId: exec.fromSessionId } : {}),
      });
      if (pending) try {
        await this.finishRequested(run, "stopped", [{ type: "phase", phase: "discarded" }]);
      } catch (e) {
        // 기존 계획 거부를 저장하지 못했다 → 새 세션은 띄우지 않고 실패로 닫는다 (기존은 승인 대기 그대로)
        await this.deps.store.finish(prep.id, "failed").catch((err) => console.error("[exec] 다시 계획 정리 실패", err));
        throw e;
      }
    } finally {
      this.release(run);
    }
    this.launchPlanning(this.occupy(prep.id), prep);
    return { id: prep.id };
  }

  private assertPending(rec: SessionRecord) {
    if (rec.meta.status !== "awaiting_approval") throw new ExecStateError("승인 대기 중인 세션이 아닙니다");
    if (planOf(rec.events)?.approved) throw new ExecStateError("이미 승인된 계획입니다");
    if (isDiscarded(rec.events)) throw new ExecStateError("이미 거부된 계획입니다");
  }

  /** 실행 세션 요청 공통: 자리를 동기로 잡고(동시 요청 중 최초 하나만), 기록을 읽어 실행 세션인지 확인 */
  private async occupyExecution(id: string) {
    if (this.closing) throw new ShuttingDownError();
    if (this.running || this.deleting.has(id)) throw new BusyError();
    const run = this.occupy(id);
    run.execute = true;
    try {
      const rec = await this.deps.store.get(id);
      if (!rec) throw new NotFoundError();
      if (rec.meta.deletePending) throw new DeletePendingError();
      if (rec.meta.mode !== "execute" || !rec.meta.execution) throw new ExecStateError("실행 세션이 아닙니다");
      return { run, rec, exec: rec.meta.execution };
    } catch (e) {
      this.release(run);
      throw e;
    }
  }

  /**
   * 계획 승인: 해시를 다시 계산해 화면 값과 같을 때만(StaleApprovalError → 409 + 바뀐 경로).
   * 순서: approvePlan → reopen(running) → approved 저장. 저장이 실패하면 awaiting_approval로 되돌리고 구현자는 띄우지 않는다.
   */
  async approve(id: string, shown: { planHash: string; baselineHash: string }): Promise<{ id: string }> {
    const { run, rec, exec } = await this.occupyExecution(id);
    try {
      if (rec.meta.status !== "awaiting_approval") throw new ExecStateError("승인 대기 중인 세션이 아닙니다");
      const p = planOf(rec.events);
      if (!p) throw new ExecStateError("승인할 계획이 없습니다");
      if (p.approved) throw new ExecStateError("이미 승인된 계획입니다");
      if (isDiscarded(rec.events)) throw new ExecStateError("거부된 계획입니다");
      // 화면 값은 계획 때 저장한 값과 같아야 한다: 바뀐 원본의 최신 해시를 보내 우회하지 못하게 저장값으로 재검증
      if (shown.planHash !== p.ready.planHash || shown.baselineHash !== p.ready.baselineHash) {
        throw new StaleApprovalError("승인하려는 계획·원본이 계획 때 기록과 다르다 (화면을 새로고침하세요)");
      }
      transition("plan_approval", "approve");
      const planScan = readRunJson<IntegrityEntry[]>(executionPaths(exec.root, id).integrity, isIntegrityList);
      const approval = approvePlan({ id, source: exec.projectDir, plan: p.plan, shownPlanHash: p.ready.planHash, shownBaselineHash: p.ready.baselineHash, planScan });
      await this.deps.store.reopen(id);
      try {
        await this.record(run, { type: "approved", planHash: approval.planHash, baselineHash: approval.baselineHash });
      } catch (e) {
        // 승인 기록이 없으면 구현하지 않는다. 되돌리기도 실패하면 재시작 때 markInterrupted가 interrupted로 정리
        await this.deps.store.finish(id, "awaiting_approval").catch((err) => console.error("[exec] 승인 대기 복원 실패", err));
        throw e;
      }
      const { adapters, configs } = this.adaptersAndConfigs();
      this.launch(run, (io) =>
        runImplementation({
          id, root: exec.root, projectDir: exec.projectDir, requirement: exec.requirement ?? rec.meta.topic, ...(exec.conclusion ? { conclusion: exec.conclusion } : {}), participants: rec.meta.participants, adapters, configs,
          timeoutMs: this.deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS, implementTimeoutMs: this.deps.implementTimeoutMs ?? DEFAULT_IMPLEMENT_TIMEOUT_MS,
          approval, plan: p.plan,
        }, io),
      );
      return { id };
    } catch (e) {
      this.release(run);
      throw e;
    }
  }

  /**
   * 사용자가 요청한 종료(거부·폐기) 저장. end()와 달리 실패를 삼키지 않는다: 메모리에서만 바꾸고 성공으로 응답하면
   * 재시작 뒤 거부한 계획이 다시 승인 대기로 나타난다. 실패하면 캐시·디스크는 그대로(store.finish 규칙)이고 호출자가 오류를 받는다.
   */
  private async finishRequested(run: Running, status: SessionStatus, before: SessionEvent[]) {
    const end = await this.deps.store.finish(run.id, status, undefined, before);
    before.forEach((e, i) => this.broadcast(run, { ...e, seq: end.seq - before.length + i, ts: end.ts }));
    this.broadcast(run, end);
  }

  /** 계획 거부: discarded + stopped (구현자 0회) */
  async reject(id: string): Promise<void> {
    const { run, rec } = await this.occupyExecution(id);
    try {
      this.assertPending(rec);
      // discarded와 종료를 한 번에 저장: 사이에서 죽으면 "승인 대기 + 거부 기록"이 남아 다시 승인될 수 있었다
      await this.finishRequested(run, "stopped", [{ type: "phase", phase: "discarded" }]);
    } finally {
      this.release(run);
    }
  }

  /** 끝난 실행의 사본만 지운다 (runs/<id>의 plan·patch·review 보존). 소유 표시가 다르면 WorkspaceOwnershipError (500) */
  async discard(id: string): Promise<void> {
    const { run, rec, exec } = await this.occupyExecution(id);
    try {
      const status = rec.meta.status;
      if (status === "running" || status === "awaiting_approval") throw new ExecStateError("진행 중이거나 승인 대기 중인 세션은 폐기할 수 없습니다 (승인 대기면 거부)");
      if (isDiscarded(rec.events)) throw new ExecStateError("이미 폐기된 세션입니다");
      for (const c of CANDIDATES) removeWorkspace(exec.root, id, c);
      // 마지막 이벤트를 session_end로 (SSE가 끝을 안다). discarded와 같은 쓰기로 저장
      await this.finishRequested(run, status, [{ type: "phase", phase: "discarded" }]);
    } finally {
      this.release(run);
    }
  }

  /**
   * 적용 대상: 구현·검토가 끝난(done) 온전한 후보만. 부분 구현·폐기·고정 전은 ExecStateError.
   * 적용 목록은 사본을 다시 스캔해 만든다: changes.json의 목록만 바꾸면(해시 유지) 승인 화면에 없던 변경이 적용될 수 있었다.
   * 재스캔 해시가 changes.json과 세션의 changes_ready(고정 시점 기록) 둘 다와 같아야 한다. 아니면 tampered.
   */
  private applyContext(rec: SessionRecord, candidate: CandidateName = defaultCandidate(rec.events)) {
    const exec = rec.meta.execution!;
    const paths = executionPaths(exec.root, rec.meta.id);
    if (rec.meta.status !== "done") throw new ExecStateError("구현·검토가 끝난 세션만 적용할 수 있습니다");
    if (isDiscarded(rec.events)) throw new ExecStateError("사본을 폐기한 세션입니다");
    const file = join(paths.candidate(candidate), "changes.json");
    // 후보별로 찾는다: 뒤에 온 b 기록이 a 판정에 섞이지 않게
    const frozen = rec.events.findLast((e) => e.type === "changes_ready" && e.candidate === candidate);
    if (!existsSync(file) || frozen?.type !== "changes_ready") throw new ExecStateError("고정된 변경이 없습니다");
    const saved = readRunJson<{ changesHash: string; files: (ExecFile & { omitted?: true })[]; partial?: boolean }>(file, isSavedChanges);
    if (saved.partial || frozen.partial) throw new ExecStateError("부분 구현 후보는 적용할 수 없습니다");
    const p = planOf(rec.events);
    if (!p) throw new ExecStateError("계획 기록이 없습니다");
    const workspace = paths.workspace(candidate);
    let rescanned: { changes: Change[]; changesHash: string } | null = null;
    try { rescanned = rescanChanges(paths.baseline, workspace); } catch { /* 읽지 못함 = 변조로 본다 */ }
    const tampered = !rescanned || rescanned.changesHash !== frozen.changesHash || saved.changesHash !== frozen.changesHash;
    const changes = tampered ? [] : rescanned!.changes;
    // 표시용 정보(계획 밖·검토 안 됨)도 기록을 믿지 않는다: 계획 밖은 계획 원문에서 다시 계산, 검토 안 됨은 경로가 맞을 때만
    const expected = expectedFiles(p.plan);
    const omitted = new Set(saved.files.filter((f) => f.omitted).map((f) => f.path));
    return {
      paths, candidate, changesHash: frozen.changesHash, tampered,
      outOfPlan: (path: string) => isOutOfPlan(path, expected), unreviewed: (path: string) => omitted.has(path),
      input: { source: exec.projectDir, baseline: paths.baseline, workspace, changes, excluded: p.ready.excluded },
    };
  }

  private tamperConflict(ctx: ReturnType<SessionManager["applyContext"]>) {
    return ctx.tampered ? [{ path: "", reason: "고정 이후 사본이나 변경 기록이 바뀌었습니다" }] : [];
  }

  /** 쓰기 없이 판정만 (자리를 잡지 않는다) */
  async applyPreview(id: string, candidate?: CandidateName): Promise<ApplyPreview> {
    if (this.running?.id === id || this.deleting.has(id)) throw new BusyError();
    const rec = await this.deps.store.get(id);
    if (!rec) throw new NotFoundError();
    if (rec.meta.mode !== "execute" || !rec.meta.execution) throw new ExecStateError("실행 세션이 아닙니다");
    const ctx = this.applyContext(rec, candidate);
    const { actions, conflicts } = checkApply(ctx.input);
    const checks = await this.checksOf(rec, ctx);
    return {
      changesHash: ctx.changesHash,
      conflicts: [...this.tamperConflict(ctx), ...conflicts],
      files: actions.map((a) => ({ path: a.path, action: a.op, outOfPlan: ctx.outOfPlan(a.path), ...(ctx.unreviewed(a.path) ? { unreviewed: true as const } : {}) })),
      untested: checks.untested,
      failedChecks: checks.failedChecks,
    };
  }

  /** 테스트 판정 (적용 면제·미리보기 공용). 의존성 해시는 매번 다시 계산한다 */
  private checksOf(rec: SessionRecord, ctx: ReturnType<SessionManager["applyContext"]>) {
    return checkState({ candidateDir: ctx.input.workspace, source: ctx.input.source, changes: ctx.input.changes, changesHash: ctx.changesHash, candidate: ctx.candidate, events: rec.events });
  }

  /** 테스트를 시작할 수 없는 이유 (없으면 null) */
  private checkBlockedReason(ctx: ReturnType<SessionManager["applyContext"]>): string | null {
    if (process.platform !== "darwin") return "테스트 실행은 macOS에서만 됩니다";
    if (this.checksBlocked) return this.checksBlocked;
    if (ctx.tampered) return "고정 이후 사본이나 변경 기록이 바뀌었습니다";
    const j = readJournal(ctx.paths.applyJournal);
    if (j && j.state !== "reverted") return "원본에 적용한 세션은 테스트할 수 없습니다 (되돌린 뒤 다시 할 수 있습니다)";
    return null;
  }

  /** GET checks/preview: 스크립트 본문·훅, checkHash, 의존성 상태, 기준 변경, 최근 결과 (쓰기 없음) */
  async checksPreview(id: string, candidate?: CandidateName): Promise<ChecksPreview> {
    if (this.deleting.has(id)) throw new BusyError();
    const rec = await this.deps.store.get(id);
    if (!rec) throw new NotFoundError();
    if (rec.meta.mode !== "execute" || !rec.meta.execution) throw new ExecStateError("실행 세션이 아닙니다");
    const ctx = this.applyContext(rec, candidate);
    const { candidateHash: _c, depsHash: _d, ...state } = await this.checksOf(rec, ctx);
    const held = this.running?.id === id ? this.running.heldCheck : undefined;
    const blocked = held ? "자손 정리에 실패했습니다: 중지를 눌러 다시 정리하세요" : this.checkBlockedReason(ctx);
    let fix: ChecksPreview["fix"];
    if (ctx.candidate === "a") {
      const f = this.fixState(rec, ctx);
      fix = { eligible: !f.reason, ...(f.reason ? { reason: f.reason } : {}), scripts: f.targets.map((e) => e.script), runIds: f.targets.map((e) => e.runId), policyHint: f.targets.some((e) => !!e.policyHint) };
    }
    return { ...state, limits: DEFAULT_LIMITS, ...(blocked ? { blocked } : {}), ...(fix ? { fix } : {}) };
  }

  /** 수정 1회 가능 여부 (startFix·미리보기 공용). ctx = 후보 a */
  private fixState(rec: SessionRecord, ctx: ReturnType<SessionManager["applyContext"]>) {
    const targets = fixTargets(rec.events, ctx.changesHash);
    const j = readJournal(ctx.paths.applyJournal);
    const reason = rec.events.some((e) => e.type === "fix_start") ? "수정은 한 번만 할 수 있습니다"
      : ctx.tampered ? "고정 이후 사본이나 변경 기록이 바뀌었습니다"
      : j && j.state !== "reverted" ? "원본에 적용한 세션은 수정할 수 없습니다 (되돌린 뒤 다시 할 수 있습니다)"
      : !targets.length ? "0이 아닌 코드로 실패한 테스트가 없습니다"
      : undefined;
    return { reason, targets };
  }

  /**
   * 수정 1회 (P3 PR3): a의 테스트 실패 로그 끝을 구현자에게 주고 b를 만든다. 세션 상태는 done 그대로(a를 계속 쓸 수 있게).
   * fix_start를 먼저 저장한다: 2회째 거부와 재시작 정리(recoverFixes)의 근거.
   */
  async startFix(id: string, req: { changesHash: string; runIds?: string[] }): Promise<{ id: string }> {
    const { run, rec, exec } = await this.occupyExecution(id);
    try {
      if (rec.events.some((e) => e.type === "fix_start")) throw new ExecStateError("수정은 한 번만 할 수 있습니다");
      const ctx = this.applyContext(rec, "a");
      if (req.changesHash !== ctx.changesHash) throw new StaleApprovalError("수정하려는 변경이 고정된 후보 a와 다릅니다 (화면을 새로고침하세요)");
      const { reason, targets } = this.fixState(rec, ctx);
      if (reason) throw new ExecStateError(reason);
      // 확인 화면에 보인 실패 실행과 같아야 한다: 그 뒤 다른 탭에서 재실행하면 보지 않은 로그가 구현자에게 간다 (HTTP는 필수, 내부 호출은 생략 가능)
      if (req.runIds && [...req.runIds].sort().join("\n") !== targets.map((e) => e.runId).sort().join("\n")) {
        throw new StaleApprovalError("수정 대상 테스트 결과가 확인한 뒤 바뀌었습니다 (화면을 새로고침하세요)");
      }
      const p = planOf(rec.events)!; // applyContext가 확인했다
      const approved = rec.events.findLast((e) => e.type === "approved");
      if (!approved) throw new ExecStateError("승인 기록이 없습니다");
      const scripts = detectScripts(ctx.input.workspace);
      const logDir = join(ctx.paths.candidate("a"), "checks");
      const failures = targets.map((e) => {
        let tail: string;
        try { tail = readLogTail(join(logDir, `${e.runId}.log`), Math.floor(TAIL_BYTES / targets.length)); } catch { tail = "(출력 기록을 읽지 못했습니다)"; }
        return { script: e.script, body: scripts.find((s) => s.script === e.script)?.body ?? "", tail, policyHint: !!e.policyHint };
      });
      await this.record(run, {
        type: "fix_start", candidate: "b", from: "a", fromChangesHash: ctx.changesHash,
        scripts: targets.map((e) => e.script), runIds: targets.map((e) => e.runId), policyHint: targets.some((e) => !!e.policyHint),
      });
      run.fix = true;
      const { adapters, configs } = this.adaptersAndConfigs();
      this.launch(run, (io) =>
        runFix({
          id, root: exec.root, projectDir: exec.projectDir, requirement: exec.requirement ?? rec.meta.topic, ...(exec.conclusion ? { conclusion: exec.conclusion } : {}), participants: rec.meta.participants, adapters, configs,
          timeoutMs: this.deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS, implementTimeoutMs: this.deps.implementTimeoutMs ?? DEFAULT_IMPLEMENT_TIMEOUT_MS, plan: p.plan, failures,
          fix: { root: exec.root, id, source: exec.projectDir, from: "a", to: "b", fromChangesHash: ctx.changesHash, ready: p.ready, plan: p.plan, approvedAt: approved.ts },
        }, io),
      );
      return { id };
    } catch (e) {
      this.release(run);
      throw e;
    }
  }

  /** 서버 시작 때 (recoverChecks 뒤): 끝나지 않은 수정을 닫는다. fix_end가 없으면 interrupted를 더하고, fix_end만 있고 session_end가 없으면 종료만. 상태는 그대로(done) */
  async recoverFixes(): Promise<number> {
    let n = 0;
    for (const m of await this.deps.store.list()) {
      if (m.mode !== "execute" || !m.execution || m.deletePending) continue;
      const rec = await this.deps.store.get(m.id);
      const i = rec ? rec.events.findLastIndex((e) => e.type === "fix_start") : -1;
      if (!rec || i < 0) continue;
      const ended = rec.events.slice(i).some((e) => e.type === "fix_end");
      // fix_end와 session_end는 따로 저장된다: 그 사이에 죽으면 fix_end만 남아 화면이 진행 중에 갇힌다 → session_end만 더한다
      if (ended && rec.events.at(-1)?.type === "session_end") continue;
      await this.deps.store.finish(m.id, rec.meta.status, undefined, ended ? [] : [{ type: "fix_end", candidate: "b", outcome: "interrupted" }]);
      n++;
    }
    return n;
  }

  /**
   * 테스트 시작 (P3 PR2b): 자리 → 상태·해시 대조 → 의존성(409) → 사본 → 자가 점검(503) → checks_start 저장 → 202.
   * 실행은 뒤에서 돌고 끝나면 finishRequested(done, [checks_end]). 자손 정리가 실패하면 자리·사본을 쥔 채 남는다(heldCheck).
   */
  async startCheck(id: string, req: { script: CheckScript; checkHash: string; candidate?: CandidateName }): Promise<{ runId: string }> {
    const { run, rec, exec } = await this.occupyExecution(id);
    let copy: VerifiedCheckCopy | undefined;
    try {
      const ctx = this.applyContext(rec, req.candidate);
      const blocked = this.checkBlockedReason(ctx);
      if (blocked) throw process.platform !== "darwin" || blocked === this.checksBlocked ? new ChecksUnavailableError(blocked) : new ExecStateError(blocked);
      const state = await this.checksOf(rec, ctx);
      if (!state.deps.ok) throw new ChecksDepsError(state.deps.reasons);
      const s = state.scripts.find((x) => x.script === req.script);
      if (!s?.checkHash) throw new ExecStateError(`package.json에 ${req.script} 스크립트가 없습니다`);
      if (s.checkHash !== req.checkHash) throw new StaleApprovalError("테스트를 승인한 뒤 후보·의존성·격리 정책이 바뀌었습니다 (화면을 새로고침하세요)");
      const runId = nanoid();
      copy = await prepareCheckCopy({ root: exec.root, id, runId, candidateDir: ctx.input.workspace, candidateHash: state.candidateHash!, source: exec.projectDir, depsHash: state.depsHash!, script: req.script });
      const sc = await selfCheck(copy, { root: exec.root });
      if (!sc.ok) throw new ChecksUnavailableError(`격리 자가 점검 실패: ${sc.failures.join(", ")}`);
      const logDir = join(ctx.paths.candidate(ctx.candidate), "checks");
      await mkdir(logDir, { recursive: true });
      const base = { runId, candidate: ctx.candidate, changesHash: ctx.changesHash, checkHash: s.checkHash, script: req.script };
      await this.record(run, { type: "checks_start", ...base });
      const started = copy;
      copy = undefined; // 여기부터 정리는 runChecks가 맡는다
      void this.runChecks(run, started, { root: exec.root, logPath: join(logDir, `${runId}.log`), base, baselineChanged: state.baselineChanged });
      return { runId };
    } catch (e) {
      if (copy) { try { removeCheckRun(exec.root, id, copy.runId); } catch (err) { console.error("[check] 사본 정리 실패", err); } }
      this.release(run);
      throw e;
    }
  }

  private async runChecks(run: Running, copy: VerifiedCheckCopy, a: { root: string; logPath: string; base: { runId: string; candidate: string; changesHash: string; checkHash: string; script: CheckScript }; baselineChanged: string[] }) {
    let r: CheckResult;
    try {
      r = await runCheck({ copy, root: a.root, logPath: a.logPath, signal: run.controller.signal });
    } catch (e) {
      // 시작 전 예외(로그 열기 등)여도 자손이 없다고 단정하지 않는다: 정리 실패로 두고 중지로 다시 정리
      r = { outcome: "unavailable", detail: e instanceof Error ? e.message : String(e), durationMs: 0, outputBytes: 0, truncated: false, tail: "", cleanup: { ok: false, code: null, events: [], groupKilled: false } };
    }
    const outcome = run.interrupted && r.outcome === "stopped" ? "interrupted" : r.outcome;
    const end: SessionEvent = {
      type: "checks_end", ...a.base, outcome, durationMs: r.durationMs, outputBytes: r.outputBytes, truncated: r.truncated, baselineChanged: a.baselineChanged, cleanupOk: r.cleanup.ok,
      ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}), ...(r.signal ? { signal: r.signal } : {}), ...(r.detail ? { detail: r.detail } : {}),
      ...(outcome === "failed" && policyHintOf(r.tail) ? { policyHint: true as const } : {}),
    };
    // 저장 실패: 한 번 더 시도하고, 그래도 실패하면 메모리에서만 닫는다. 마지막 이벤트가 checks_start로 남으면
    // 화면이 실행 중에 갇혀 SSE 재접속을 반복한다. 메모리 결과는 unavailable(면제 근거 아님), 디스크는 재시작 때 interrupted로 닫힌다
    const saved = await this.finishRequested(run, "done", [end]).then(() => true, () => this.finishRequested(run, "done", [end]).then(() => true, (err) => {
      console.error("[check] 결과 저장 실패 — 메모리에서만 종료", err);
      return false;
    }));
    if (!saved) {
      const lost: SessionEvent = { ...end, outcome: "unavailable", detail: "결과를 저장하지 못했습니다 (서버를 다시 시작하면 중단으로 기록됩니다)" };
      const stored = this.deps.store.endInMemory(run.id, "done", [lost]);
      if (stored) { this.broadcast(run, { ...lost, seq: stored.seq - 1, ts: stored.ts }); this.broadcast(run, stored); }
    }
    if (r.cleanup.ok || run.interrupted) {
      // 서버 종료 중 정리 실패는 재시작 정리(reapStaleChecks)가 맡는다
      if (r.cleanup.ok) { try { removeCheckRun(a.root, run.id, a.base.runId); } catch (err) { console.error("[check] 사본 정리 실패 (재시작 때 다시 정리)", err); } }
      this.release(run);
      return;
    }
    run.heldCheck = { root: a.root, runId: a.base.runId, retrying: false };
  }

  /** 정리 실패로 쥔 자리: 다시 reap하고 성공하면 사본을 지우고 놓는다 */
  private async retryHeldCheck(run: Running) {
    const h = run.heldCheck!;
    if (h.retrying) return;
    h.retrying = true;
    try {
      const r = await reapCheckRun(h.root, run.id, h.runId);
      if (r.cleaned) { run.heldCheck = undefined; this.release(run); }
      else console.error("[check] 자손 정리 재시도 실패", r.reason);
    } finally {
      h.retrying = false;
    }
  }

  /**
   * 서버 시작 때 (잠금·markInterrupted 뒤, listen 전): 실행 세션 루트마다 남은 테스트 실행을 정리하고, 끝나지 않은 runId를 interrupted로 닫는다.
   * 정리 실패가 하나라도 있으면 다음 재시작까지 테스트 실행을 전역으로 막는다. deletePending 세션은 건드리지 않는다.
   */
  async recoverChecks(): Promise<{ results: StaleResult[]; interrupted: number }> {
    const metas = (await this.deps.store.list()).filter((m) => m.mode === "execute" && m.execution);
    const skip = new Set(metas.filter((m) => m.deletePending).map((m) => m.id));
    const results: StaleResult[] = [];
    const failed: StaleResult[] = [];
    for (const root of new Set(metas.map((m) => m.execution!.root))) {
      const rs = await reapStaleChecks(root, { skipIds: skip });
      results.push(...rs);
      for (const r of rs) {
        if (r.cleaned || skip.has(r.id)) continue;
        // id ""= 루트 checks/ 목록 실패: 어느 세션 것이 남았는지 모르므로 그 루트의 실행 세션 전부를 정리 실패로 본다
        if (r.id === "") failed.push(...metas.filter((m) => m.execution!.root === root && !skip.has(m.id)).map((m) => ({ ...r, id: m.id, runId: "" })));
        failed.push(r);
      }
    }
    for (const f of failed) if (f.id) this.uncleanChecks.add(f.id);
    if (failed.length) this.checksBlocked = `재시작 정리 실패 ${failed.length}건 (${failed[0]!.id}/${failed[0]!.runId}: ${failed[0]!.reason}) — 확인 후 서버를 다시 시작하세요`;
    let interrupted = 0;
    for (const m of metas) {
      if (m.deletePending) continue;
      const rec = await this.deps.store.get(m.id);
      const open = rec ? openRuns(rec.events) : [];
      if (!rec || !open.length) continue;
      const ends: SessionEvent[] = open.map((s) => ({
        type: "checks_end", runId: s.runId, candidate: s.candidate, changesHash: s.changesHash, checkHash: s.checkHash, script: s.script,
        outcome: "interrupted", durationMs: 0, outputBytes: 0, truncated: false, baselineChanged: [],
        cleanupOk: !failed.some((f) => f.id === m.id && (f.runId === s.runId || f.runId === "")),
      }));
      await this.deps.store.finish(m.id, rec.meta.status, undefined, ends);
      interrupted += open.length;
    }
    return { results, interrupted };
  }

  /**
   * 원본 적용 (implementation-mode §5). 사전 충돌이면 쓰기 0회 + ApplyConflictError, 기록도 안 남긴다.
   * 쓰는 중 멈추면 apply_end(ok:false)를 남기고 예외를 올린다 (journal이 started로 남아 되돌리기·삭제 거부의 근거가 된다).
   */
  async apply(id: string, req: { changesHash: string; confirmOutOfPlan?: boolean; confirmUntested?: boolean; confirmFailedChecks?: boolean; candidate?: CandidateName }): Promise<{ applied: number; skipped: number }> {
    const { run, rec } = await this.occupyExecution(id);
    try {
      const ctx = this.applyContext(rec, req.candidate);
      const j = readJournal(ctx.paths.applyJournal);
      if (j && j.state !== "reverted") {
        throw new ExecStateError(j.state === "done" ? "이미 적용했습니다 (되돌린 뒤 다시 적용할 수 있습니다)" : "끝나지 않은 적용·되돌리기 기록이 있습니다 (되돌리기로 복구하세요)");
      }
      if (req.changesHash !== ctx.changesHash) throw new StaleApprovalError("적용하려는 변경이 고정된 후보와 다릅니다 (화면을 새로고침하세요)");
      const checks = await this.checksOf(rec, ctx);
      if (checks.untested && !req.confirmUntested) throw new ApplyInputError("테스트를 통과하지 않은 변경이라는 경고를 확인해야 합니다");
      if (checks.failedChecks.length && !req.confirmFailedChecks) throw new ApplyInputError(`최근 테스트가 실패했다는 경고를 확인해야 합니다 (${checks.failedChecks.join(", ")})`);
      const tampered = this.tamperConflict(ctx);
      if (tampered.length) throw new ApplyConflictError(tampered);
      if (ctx.input.changes.some((c) => ctx.outOfPlan(c.path)) && !req.confirmOutOfPlan) throw new ApplyInputError("계획 밖 변경을 확인해야 합니다");
      const base = { type: "apply_end" as const, candidate: ctx.candidate, changesHash: ctx.changesHash };
      let r: { applied: number; skipped: number };
      try {
        r = applyCandidate({ ...ctx.input, journal: ctx.paths.applyJournal, candidate: ctx.candidate, changesHash: ctx.changesHash });
      } catch (e) {
        if (!(e instanceof ApplyConflictError)) {
          const failed = { ...base, ok: false, error: e instanceof Error ? e.message : String(e), ...(e instanceof ApplyStoppedError ? { path: e.path } : {}) };
          await this.finishRequested(run, rec.meta.status, [failed]).catch((err) => console.error("[exec] 적용 실패 기록 실패", err));
        }
        throw e;
      }
      await this.finishRequested(run, rec.meta.status, [{ ...base, ok: true, ...r }]);
      return r;
    } finally {
      this.release(run);
    }
  }

  /** 되돌리기: 이번에 쓴 파일 중 아직 후보 내용인 것만 기준으로. 사본이 없어도(폐기 뒤) baseline/과 journal로 한다 */
  async revert(id: string, startedAt?: string): Promise<RevertResult> {
    const { run, rec, exec } = await this.occupyExecution(id);
    try {
      const paths = executionPaths(exec.root, id);
      // 화면이 본 적용 기록과 같아야 한다: 다른 탭에서 되돌리고 다른 후보를 적용했으면 그 적용을 지우게 된다 (HTTP는 필수)
      if (startedAt !== undefined && readJournal(paths.applyJournal)?.startedAt !== startedAt) {
        throw new StaleApprovalError("되돌리려는 적용 기록이 화면과 다릅니다 (화면을 새로고침하세요)");
      }
      const r = revertApply({ source: exec.projectDir, baseline: paths.baseline, journal: paths.applyJournal });
      // 되돌린 후보는 journal에 적힌 것 (지금 기본 후보가 아니라)
      await this.finishRequested(run, rec.meta.status, [{ type: "revert_end", candidate: readJournal(paths.applyJournal)!.candidate, ...r }]);
      return r;
    } finally {
      this.release(run);
    }
  }

  private launchDiscussion(
    run: Running,
    opts: Pick<RunSessionOptions, "topic" | "participants" | "rounds" | "untilConsensus" | "confirmEachRound" | "workspaceDir" | "referenceDir" | "resume" | "retry" | "independentFirst">,
  ) {
    this.launch(run, (io) =>
      runSession({
        ...opts, ...io, adapters: this.deps.agents.adapters(), // 시작 시점 스냅숏: 실행 중 수정돼도 이 세션은 같은 어댑터
        threadScope: run.id, turnTimeoutMs: this.deps.turnTimeoutMs, maxParallel: this.deps.maxParallelTurns,
        shouldConclude: () => run.concludeRequested,
        takeDirectives: () => run.directives.splice(0),
        // 라운드마다 확인: 실행을 살려 둔 채 선택을 기다린다 (중지·종료는 runSession이 abort로 푼다). 이미 결론 요청이 있으면 바로 결론
        waitAtRoundEnd: (round) =>
          new Promise((resolve) => {
            run.paused = {
              round,
              resolve: (action) => {
                run.paused = null;
                resolve(action);
              },
            };
          }),
      }),
    );
  }

  /** runner를 실행 자리에서 돌린다: 이벤트 저장·전파(pipe), 종료는 store.finish(end) 경유 */
  private launch(run: Running, runner: Runner) {
    const { id } = run;
    const emit = (e: SessionEvent) => {
      // 종료 이벤트는 결과 저장이 확정된 뒤 finish가 기록·전파한다 (저장 실패인데 화면엔 완료로 보이는 것 방지)
      if (e.type === "session_end") return;
      // 저장(pipe)을 기다리지 않고 바로 닫는다: runSession은 결론 직전 지시를 꺼낸 뒤 await 없이 summary_start를 낸다
      if (e.type === "summary_start") run.summarizing = true;
      // 앞선 필수 이벤트 저장이 실패했으면 대기 중인 이벤트는 버린다: 질문 없는 답변 같은 반쪽 기록이
      // 남으면 다음 후속 질문에서 restoreHistory가 정상 기록으로 복원한다
      run.pipe = run.pipe.then(() => (run.storageFailed ? undefined : this.record(run, e))).catch((err) => {
        console.error("[session] 이벤트 저장 실패 — 세션을 중단하고 실패로 종료", err);
        // 빠진 이벤트가 있으면 화면·기록이 어긋나고 후속 질문의 맥락 복원도 틀어진다 → 더 진행하지 않는다
        run.storageFailed = true;
        run.controller.abort();
      });
    };
    const end = async (status: SessionStatus, result?: string) => {
      // 저장 실패 여부는 체인 안에서 판정한다: 앞선 이벤트 저장이 아직 끝나지 않았을 수 있다
      run.pipe = run.pipe.then(async () => {
        if (!run.storageFailed) return this.end(run, status, result);
        await this.note(run, run.fix ? "이벤트 저장 실패: 수정을 멈춥니다 (후보 a는 그대로)" : "이벤트 저장 실패: 세션을 실패로 종료합니다");
        // 수정 1회는 done으로 닫는다: failed면 applyContext(status done만)가 멀쩡한 a까지 막는다. 빠진 fix_end는 재시작 때 recoverFixes가 닫는다
        await this.end(run, run.fix ? "done" : "failed");
      });
      await run.pipe;
    };
    const onResume = (slotId: string, resumeId: string) => {
      run.pipe = run.pipe.then(() => (run.storageFailed ? undefined : this.deps.store.setResumeId(id, slotId, resumeId))).catch((err) => console.error("[session] resumeId 저장 실패", err));
    };

    void runner({ signal: run.controller.signal, emit, onResume })
      .then(async (r) => {
        // 서버 종료로 끊긴 세션은 사용자 중지(stopped)와 구분해 interrupted로 남긴다
        await end(run.interrupted && r.status === "stopped" ? "interrupted" : r.status, r.result);
      })
      .catch(async (err) => {
        console.error("[session] 실행 실패", err);
        await end("failed");
      })
      .finally(() => this.release(run));
  }

  /**
   * 실행 자리를 비우고 구독자에게 종료를 알린다. 정상 종료와 준비 실패가 같은 길을 탄다:
   * 준비 중(mkdir·reopen 대기)에도 subscribe가 리스너를 붙일 수 있어서, 끊지 않으면 그 SSE는 ping만 받으며 남는다.
   */
  private release(run: Running) {
    if (this.running === run) this.running = null;
    run.paused = null;
    for (const l of run.listeners) l.onEnd?.();
    run.listeners.clear();
    run.settle();
  }

  /**
   * 종료 이벤트·결과를 저장하고 전파한다. 결과 저장에 실패하면 오류를 남기고 failed로 끝낸다.
   * 오류 기록과 실패 종료 저장은 각각 따로 시도하고, 둘 다 못 쓰면(디스크 가득 참 등) 메모리 상태라도
   * failed로 바꾸고 구독자에게 종료를 알린다 — running으로 남으면 후속 질문·새 세션이 막히고 SSE가 재접속을 반복한다.
   * 디스크엔 running으로 남을 수 있지만 재시작 시 markInterrupted가 정리한다.
   */
  private async end(run: Running, status: SessionStatus, result?: string) {
    try {
      this.broadcast(run, await this.deps.store.finish(run.id, status, result));
      return;
    } catch (err) {
      console.error("[session] 종료 저장 실패", err);
    }
    // 수정 1회는 대비책도 done: failed로 남으면 applyContext가 멀쩡한 a까지 막는다 (빠진 fix_end는 recoverFixes가 닫는다)
    const fallback: SessionStatus = run.fix ? "done" : "failed";
    await this.note(run, run.fix ? "결과 저장 실패: 수정을 멈춥니다 (후보 a는 그대로)" : "결과 저장 실패: 세션을 실패로 종료합니다");
    try {
      this.broadcast(run, await this.deps.store.finish(run.id, fallback));
    } catch (err) {
      console.error(`[session] 대비 종료(${fallback})도 저장하지 못함 — 메모리에서만 처리`, err);
      const end = this.deps.store.endInMemory(run.id, fallback);
      this.broadcast(run, end ?? { type: "session_end", status: fallback, seq: run.lastSeq + 1, ts: new Date().toISOString() });
    }
  }

  /** 오류를 기록·전파한다. 저장도 실패하면 현재 구독자에게라도 알린다 */
  private async note(run: Running, message: string) {
    const error: SessionEvent = { type: "error", message };
    try {
      await this.record(run, error);
    } catch (err) {
      console.error("[session] 오류 이벤트 저장 실패", err);
      this.broadcast(run, { ...error, seq: run.lastSeq + 1, ts: new Date().toISOString() });
    }
  }

  private async record(run: Running, e: SessionEvent) {
    this.broadcast(run, await this.deps.store.append(run.id, e));
  }

  private broadcast(run: Running, stored: StoredEvent) {
    const e = stored;
    run.lastSeq = stored.seq;
    if (e.type === "turn_start" || e.type === "summary_start") run.partial.set(e.slotId, "");
    else if (e.type === "text_delta" && run.partial.has(e.slotId)) run.partial.set(e.slotId, e.replace ? e.text : run.partial.get(e.slotId)! + e.text);
    else if (e.type === "turn_end") run.partial.delete(e.slotId);
    else if (e.type === "session_end") run.partial.clear();
    for (const l of run.listeners) l.onEvent(stored);
  }

  /** 진행 중(준비 중 포함)·삭제 중이면 BusyError. await 전에 호출해 경쟁을 막는다 */
  private assertIdle(id: string) {
    if (this.running?.id === id || this.deleting.has(id)) throw new BusyError();
  }

  async archive(id: string, archived: boolean): Promise<SessionMeta> {
    this.assertIdle(id);
    const rec = await this.deps.store.get(id);
    if (!rec) throw new NotFoundError();
    if (rec.meta.status === "running") throw new BusyError();
    if (rec.meta.deletePending) throw new DeletePendingError();
    return this.deps.store.setArchived(id, archived);
  }

  /**
   * 세션이 남긴 파일을 지운다: 작업 폴더 → 로컬 LLM 대화 기록 → 결론·세션 JSON(store.remove, JSON이 마지막).
   * CLI 자체 기록(~/.claude·~/.codex)은 건드리지 않는다. 진행 중인 세션은 거부하므로 살아 있는 구독자는 없고,
   * 삭제 중 들어오는 구독·후속 질문·재시도는 deleting으로 막는다.
   */
  async delete(id: string): Promise<void> {
    this.assertIdle(id);
    this.deleting.add(id);
    try {
      const rec = await this.deps.store.get(id);
      if (!rec) throw new NotFoundError();
      if (rec.meta.status === "running") throw new BusyError();
      const state = rec.meta.execution && readJournal(executionPaths(rec.meta.execution.root, id).applyJournal)?.state;
      if (state === "started" || state === "reverting") throw new ApplyPendingError("끝나지 않은 원본 적용 기록이 있어 지울 수 없습니다 (되돌리기로 복구한 뒤 삭제하세요)");
      if (this.uncleanChecks.has(id)) throw new ApplyPendingError("정리하지 못한 테스트 실행이 남아 있어 지울 수 없습니다 (확인 후 서버를 다시 시작하세요)");
      // 파일을 지우기 전에 삭제 시작을 디스크에 남긴다: 중간에 실패하거나 서버가 죽어도 반쯤 지운 세션을
      // 후속 질문·재시도로 다시 돌리지 않게 (작업 폴더·대화 맥락이 이미 없을 수 있다). 다시 삭제만 허용
      if (!rec.meta.deletePending) await this.deps.store.setDeletePending(id);
      await rm(join(this.deps.workspaceRoot, id), { recursive: true, force: true });
      const exec = rec.meta.execution;
      if (exec) {
        // 사본은 소유 표시가 맞을 때만 지운다. 못 지우면(불일치·권한 등) 예외를 그대로 올린다: 세션·실행 기록·deletePending을
        // 남겨 경로·이유를 보이고 다시 삭제할 수 있게 (예전엔 경고만 하고 성공 → 사본이 고아로 남았다)
        for (const c of CANDIDATES) removeWorkspace(exec.root, id, c);
        // 테스트 사본: 끝난 실행은 이미 지웠다. 남은 것(정리 중 서버 종료 등)도 소유 표시가 맞을 때만
        const checksDir = join(exec.root, "checks", id);
        for (const runId of existsSync(checksDir) ? readdirSync(checksDir) : []) removeCheckRun(exec.root, id, runId);
        await rm(checksDir, { recursive: true, force: true });
        await rm(executionPaths(exec.root, id).run, { recursive: true, force: true });
      }
      const { threadsDir } = this.deps;
      if (threadsDir) {
        // 세션별 대화 기록 폴더 (이어하기 폴백으로 교체된 옛 기록까지 함께)
        await rm(join(threadsDir, id), { recursive: true, force: true });
        // 범위 도입 전 세션: 옛 위치에 resumeId(nanoid) 이름으로 있다. 로컬 LLM 슬롯의 최신 값만 알 수 있다
        const local = new Set(this.deps.agents.configs().filter((c) => c.adapter === "openai-compat").map((c) => c.id));
        for (const p of rec.meta.participants) {
          const rid = rec.meta.resumeIds?.[p.slotId];
          if (rid && local.has(p.agentId) && THREAD_ID.test(rid)) await rm(join(threadsDir, `${rid}.json`), { force: true });
        }
      }
      if (!(await this.deps.store.remove(id))) throw new NotFoundError();
    } finally {
      this.deleting.delete(id);
    }
  }

  stop(id: string): boolean {
    const run = this.running;
    if (run?.id !== id) return false;
    if (run.heldCheck) void this.retryHeldCheck(run).catch((err) => console.error("[check] 정리 재시도 실패", err));
    else run.controller.abort();
    return true;
  }

  /** 진행 중인 그 세션이면 결론 요청 플래그를 세운다 (현재 발언은 끝까지, 다음 턴 대신 결론) */
  conclude(id: string): boolean {
    if (this.running?.id !== id || this.running.execute) return false;
    this.running.concludeRequested = true;
    this.running.paused?.resolve("conclude"); // 라운드 끝에서 멈춰 있으면 바로 결론으로
    return true;
  }

  /**
   * 라운드마다 확인: 그 세션이 round 끝에서 멈춰 있으면 다음 라운드로 (아니면 false).
   * round = 화면이 본 멈춤 라운드: 연결이 끊긴 탭의 예전 "계속"이 사용자가 보지 않은 다음 멈춤을 풀지 않게 한다.
   * 중지 요청 뒤(정리 중)에도 false — 기다림은 abort로 이미 풀렸다
   */
  nextRound(id: string, round: number): boolean {
    const run = this.running;
    if (run?.id !== id || run.execute || !run.paused || run.paused.round !== round || run.controller.signal.aborted) return false;
    run.paused.resolve("continue");
    return true;
  }

  /** 진행 중인 그 세션이면 지시를 대기열에 넣고 대기 건수를 돌려준다. 아니거나 결론 정리 중·중지 요청됨이면 null */
  addDirective(id: string, text: string): number | null {
    const run = this.running;
    // 중지(abort) 뒤에도 정리가 끝날 때까지 running이 남는다 → 다음 턴이 없으므로 받지 않는다
    if (run?.id !== id || run.execute || run.summarizing || run.controller.signal.aborted) return null;
    return run.directives.push(text);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const run = this.running;
    if (!run) return;
    run.interrupted = true;
    run.controller.abort();
    if (run.heldCheck) this.release(run); // 정리 실패로 쥔 자리: 기다릴 실행이 없다 (재시작 정리가 맡는다)
    await run.done;
  }

  /** 저장된 이벤트를 리플레이하고, 진행 중이면 누적 텍스트를 합성 델타 1개로 보낸 뒤 라이브로 이어준다. */
  async subscribe(id: string, onEvent: (e: StoredEvent) => void, onEnd?: () => void): Promise<(() => void) | null> {
    if (this.deleting.has(id)) return null;
    const run = this.running?.id === id ? this.running : null;
    if (!run) {
      const rec = await this.deps.store.get(id);
      if (!rec) return null;
      rec.events.forEach(onEvent);
      onEnd?.();
      return () => {};
    }
    const listener: Listener = { onEvent, onEnd };
    // 체인 안에서 등록해야 리플레이와 라이브 사이에 빠지거나 겹치는 이벤트가 없다
    const registered = run.pipe.then(async () => {
      const rec = await this.deps.store.get(id);
      rec?.events.forEach(onEvent);
      // 저장되지 않는 델타를 슬롯별로 복원: 다음 라이브 이벤트(lastSeq+1)보다 앞서도록 소수 seq를 쓴다
      // (슬롯마다 다른 값: 클라이언트는 seq가 같거나 작은 이벤트를 버린다)
      // replace: 자동 재접속한 클라이언트는 이미 일부 델타를 갖고 있으므로 누적이 아니라 교체해야 한다
      const open = [...run.partial].filter(([, text]) => text);
      open.forEach(([slotId, text], i) => {
        onEvent({ type: "text_delta", slotId, text, replace: true, seq: run.lastSeq + (i + 1) / (open.length + 1), ts: new Date().toISOString() });
      });
      if (this.running === run) run.listeners.add(listener);
      else onEnd?.();
    });
    run.pipe = registered;
    await registered;
    return () => run.listeners.delete(listener);
  }
}
