import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { AgentAdapter, AgentConfig, CreateSessionInput, FollowupInput, SessionEvent, SessionMeta, SessionStatus, StoredEvent } from "./types.ts";
import { THREAD_ID } from "./agents/openaiCompat.ts";
import type { SessionStore } from "./store/sessionStore.ts";
import { assignSlots } from "./orchestrator/participants.ts";
import { runSession, type RunSessionOptions } from "./orchestrator/runSession.ts";
import { restoreHistory } from "./orchestrator/history.ts";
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
  storageFailed: boolean; // 필수 이벤트(발언·질문 등) 저장 실패 → 기록이 빠진 채 done으로 끝내지 않는다 // 서버 종료로 끊긴 경우 (사용자 중지와 구분)
}

export class SessionManager {
  private running: Running | null = null;
  private closing = false; // shutdown 시작 후 새 실행 거부 (shutdown은 처음 잡은 실행만 기다리므로)
  private deleting = new Set<string>(); // 삭제 중인 세션: 후속 질문·재시도·구독·보관을 막는다

  constructor(
    private deps: {
      store: SessionStore;
      /** 에이전트 목록·어댑터 (등록·수정으로 바뀔 수 있어 실행할 때마다 조회한다) */
      agents: { configs(): AgentConfig[]; adapters(): Record<string, AgentAdapter> };
      workspaceRoot: string;
      threadsDir?: string; // 로컬 LLM 대화 기록 폴더 (삭제 때 함께 지운다)
      turnTimeoutMs?: number;
      maxParallelTurns?: number; // 독립 라운드 동시 실행 상한 (기본 2)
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
    this.launch(run, {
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
      const { meta } = rec;
      const history = restoreHistory(rec.events, meta.participants);
      const workspaceDir = join(this.deps.workspaceRoot, id);
      await mkdir(workspaceDir, { recursive: true });
      await this.deps.store.reopen(id);
      this.launch(run, {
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
      if (meta.status !== "failed" && meta.status !== "interrupted") throw new RetryNotAllowedError("실패하거나 중단된 세션만 재시도할 수 있습니다");
      const plan = planRetry(rec.events, meta.participants);
      if (typeof plan === "string") throw new RetryNotAllowedError(plan);
      const history = restoreHistory(rec.events, meta.participants);
      const workspaceDir = join(this.deps.workspaceRoot, id);
      await mkdir(workspaceDir, { recursive: true });
      await this.deps.store.reopen(id);
      this.launch(run, {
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

  private launch(
    run: Running,
    opts: Pick<RunSessionOptions, "topic" | "participants" | "rounds" | "untilConsensus" | "confirmEachRound" | "workspaceDir" | "referenceDir" | "resume" | "retry" | "independentFirst">,
  ) {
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
        await this.note(run, "이벤트 저장 실패: 세션을 실패로 종료합니다");
        await this.end(run, "failed");
      });
      await run.pipe;
    };
    const onResume = (slotId: string, resumeId: string) => {
      run.pipe = run.pipe.then(() => (run.storageFailed ? undefined : this.deps.store.setResumeId(id, slotId, resumeId))).catch((err) => console.error("[session] resumeId 저장 실패", err));
    };

    void runSession({
      ...opts, adapters: this.deps.agents.adapters(), // 시작 시점 스냅숏: 실행 중 수정돼도 이 세션은 같은 어댑터
      threadScope: id, signal: run.controller.signal, emit, onResume, turnTimeoutMs: this.deps.turnTimeoutMs, maxParallel: this.deps.maxParallelTurns,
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
    })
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
    await this.note(run, "결과 저장 실패: 세션을 실패로 종료합니다");
    try {
      this.broadcast(run, await this.deps.store.finish(run.id, "failed"));
    } catch (err) {
      console.error("[session] 실패 종료도 저장하지 못함 — 메모리에서만 failed 처리", err);
      const end = this.deps.store.endInMemory(run.id, "failed");
      this.broadcast(run, end ?? { type: "session_end", status: "failed", seq: run.lastSeq + 1, ts: new Date().toISOString() });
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
      // 파일을 지우기 전에 삭제 시작을 디스크에 남긴다: 중간에 실패하거나 서버가 죽어도 반쯤 지운 세션을
      // 후속 질문·재시도로 다시 돌리지 않게 (작업 폴더·대화 맥락이 이미 없을 수 있다). 다시 삭제만 허용
      if (!rec.meta.deletePending) await this.deps.store.setDeletePending(id);
      await rm(join(this.deps.workspaceRoot, id), { recursive: true, force: true });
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
    if (this.running?.id !== id) return false;
    this.running.controller.abort();
    return true;
  }

  /** 진행 중인 그 세션이면 결론 요청 플래그를 세운다 (현재 발언은 끝까지, 다음 턴 대신 결론) */
  conclude(id: string): boolean {
    if (this.running?.id !== id) return false;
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
    if (run?.id !== id || !run.paused || run.paused.round !== round || run.controller.signal.aborted) return false;
    run.paused.resolve("continue");
    return true;
  }

  /** 진행 중인 그 세션이면 지시를 대기열에 넣고 대기 건수를 돌려준다. 아니거나 결론 정리 중·중지 요청됨이면 null */
  addDirective(id: string, text: string): number | null {
    const run = this.running;
    // 중지(abort) 뒤에도 정리가 끝날 때까지 running이 남는다 → 다음 턴이 없으므로 받지 않는다
    if (run?.id !== id || run.summarizing || run.controller.signal.aborted) return null;
    return run.directives.push(text);
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const run = this.running;
    if (!run) return;
    run.interrupted = true;
    run.controller.abort();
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
