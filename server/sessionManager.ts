import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { nanoid } from "nanoid";
import type { AgentAdapter, AgentConfig, CreateSessionInput, SessionEvent, StoredEvent } from "./types.ts";
import type { SessionStore } from "./store/sessionStore.ts";
import { assignSlots } from "./orchestrator/participants.ts";
import { runSession } from "./orchestrator/runSession.ts";

export class BusyError extends Error {
  constructor() {
    super("이미 진행 중인 세션이 있습니다");
  }
}

type Listener = { onEvent: (e: StoredEvent) => void; onEnd?: () => void };

interface Running {
  id: string;
  controller: AbortController;
  listeners: Set<Listener>;
  pipe: Promise<void>; // 이벤트 저장·전파 순서를 보장하는 체인
  lastSeq: number;
  partial: { slotId: string; text: string } | null; // 진행 중 턴의 누적 텍스트 (재접속 복원용)
  done: Promise<void>;
  interrupted: boolean; // 서버 종료로 끊긴 경우 (사용자 중지와 구분)
}

export class SessionManager {
  private running: Running | null = null;

  constructor(
    private deps: {
      store: SessionStore;
      adapters: Record<string, AgentAdapter>;
      agentConfigs: AgentConfig[];
      workspaceRoot: string;
      turnTimeoutMs?: number;
    },
  ) {}

  runningId(): string | null {
    return this.running?.id ?? null;
  }

  partialText(id: string): string {
    return this.running?.id === id ? this.running.partial?.text ?? "" : "";
  }

  async start(input: CreateSessionInput): Promise<{ id: string }> {
    if (this.running) throw new BusyError();
    const participants = assignSlots(input.participants, this.deps.agentConfigs);
    const id = nanoid(10);
    const workspaceDir = join(this.deps.workspaceRoot, id);
    // await 전에 자리를 잡아 동시 요청의 이중 시작을 막는다
    const run: Running = {
      id, controller: new AbortController(), listeners: new Set(), pipe: Promise.resolve(),
      lastSeq: 0, partial: null, done: Promise.resolve(), interrupted: false,
    };
    this.running = run;
    try {
      await mkdir(workspaceDir, { recursive: true });
      await this.deps.store.create({
        id, topic: input.topic, participants, rounds: input.rounds, status: "running", createdAt: new Date().toISOString(),
        ...(input.referenceDir ? { referenceDir: input.referenceDir } : {}),
      });
    } catch (e) {
      this.running = null;
      throw e;
    }

    const emit = (raw: SessionEvent) => {
      // 서버 종료로 끊긴 세션은 runSession이 내는 stopped를 interrupted로 바꿔 종료 이벤트를 하나만 남긴다
      const e: SessionEvent = run.interrupted && raw.type === "session_end" && raw.status === "stopped" ? { ...raw, status: "interrupted" } : raw;
      run.pipe = run.pipe.then(() => this.record(run, e)).catch((err) => console.error("[session] 이벤트 저장 실패", err));
    };

    run.done = runSession({
      topic: input.topic, participants, rounds: input.rounds, adapters: this.deps.adapters, workspaceDir,
      referenceDir: input.referenceDir,
      signal: run.controller.signal, emit, turnTimeoutMs: this.deps.turnTimeoutMs,
    })
      .then(async (r) => {
        await run.pipe;
        const status = run.interrupted && r.status === "stopped" ? "interrupted" : r.status;
        await this.deps.store.finish(id, status, r.result);
      })
      .catch(async (err) => {
        console.error("[session] 실행 실패", err);
        await run.pipe;
        await this.deps.store.finish(id, "failed");
      })
      .finally(() => {
        this.running = null;
        for (const l of run.listeners) l.onEnd?.();
        run.listeners.clear();
      });

    return { id };
  }

  private async record(run: Running, e: SessionEvent) {
    const stored = await this.deps.store.append(run.id, e);
    run.lastSeq = stored.seq;
    if (e.type === "turn_start" || e.type === "summary_start") run.partial = { slotId: e.slotId, text: "" };
    else if (e.type === "text_delta" && run.partial?.slotId === e.slotId) run.partial.text += e.text;
    else if (e.type === "turn_end" || e.type === "session_end") run.partial = null;
    for (const l of run.listeners) l.onEvent(stored);
  }

  stop(id: string): boolean {
    if (this.running?.id !== id) return false;
    this.running.controller.abort();
    return true;
  }

  async shutdown(): Promise<void> {
    const run = this.running;
    if (!run) return;
    run.interrupted = true;
    run.controller.abort();
    await run.done;
  }

  /** 저장된 이벤트를 리플레이하고, 진행 중이면 누적 텍스트를 합성 델타 1개로 보낸 뒤 라이브로 이어준다. */
  async subscribe(id: string, onEvent: (e: StoredEvent) => void, onEnd?: () => void): Promise<(() => void) | null> {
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
      if (run.partial?.text) {
        // 저장되지 않는 델타를 복원: 다음 라이브 이벤트(lastSeq+1)보다 앞서도록 소수 seq를 쓴다
        // replace: 자동 재접속한 클라이언트는 이미 일부 델타를 갖고 있으므로 누적이 아니라 교체해야 한다
        onEvent({ type: "text_delta", slotId: run.partial.slotId, text: run.partial.text, replace: true, seq: run.lastSeq + 0.5, ts: new Date().toISOString() });
      }
      if (this.running === run) run.listeners.add(listener);
      else onEnd?.();
    });
    run.pipe = registered;
    await registered;
    return () => run.listeners.delete(listener);
  }
}
