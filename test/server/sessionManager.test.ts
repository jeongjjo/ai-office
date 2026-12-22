import { describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BusyError, NotFoundError, RetryNotAllowedError, ShuttingDownError } from "../../server/sessionManager.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import { cfgs, GateAgent, input, makeManager, makeManagerAt, waitFor } from "./helpers.ts";
import type { AgentAdapter, AgentConfig, AgentEvent, StoredEvent } from "../../server/types.ts";

const quick = (id: string) => new FakeAgent(id, () => [{ type: "text_delta", text: id }, { type: "final", text: id }]);

describe("SessionManager", () => {
  it("실행 중이면 두 번째 start는 BusyError", async () => {
    const gate = new GateAgent("claude");
    const { manager } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await expect(manager.start(input())).rejects.toBeInstanceOf(BusyError);
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
  });

  it("세션 완료 시 저장소에 done + 결과, 작업 폴더 생성", async () => {
    const { manager, store, root } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.runningId() === null);
    const rec = await store.get(id);
    expect(rec!.meta.status).toBe("done");
    expect(rec!.events.at(-1)).toMatchObject({ type: "session_end", status: "done", result: "claude" });
    expect(existsSync(join(root, "ws", id))).toBe(true);
  });

  it("진행 중 subscribe: 저장 이벤트 리플레이 + 누적 텍스트 합성 델타 1개, 이후 라이브", async () => {
    const gate = new GateAgent("claude");
    const { manager } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.partialText(id) === "안녕하세요");
    const got: StoredEvent[] = [];
    let ended = false;
    await manager.subscribe(id, (e) => got.push(e), () => (ended = true));
    expect(got.map((e) => e.type)).toEqual(["session_start", "turn_start", "status", "text_delta"]);
    expect(got.at(-1)).toMatchObject({ type: "text_delta", slotId: expect.any(String), text: "안녕하세요", replace: true });
    // 결론 정리 턴도 같은 GateAgent(제안자)라 매 폴링마다 풀어준다
    await waitFor(() => (gate.release(), ended));
    const seqs = got.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(got.filter((e) => e.type === "text_delta" && e.text === "안녕하세요")).toHaveLength(1);
    expect(got.at(-1)).toMatchObject({ type: "session_end", status: "done" });
  });

  it("독립 1라운드 진행 중 subscribe: 두 슬롯의 진행 중 발언을 각각 복원, 메타에 independentFirst", async () => {
    const g1 = new GateAgent("claude", ["클로드"]);
    const g2 = new GateAgent("codex", ["코덱스"]);
    const { manager, store } = makeManager({ claude: g1, codex: g2 });
    const { id } = await manager.start({ ...input(), independentFirst: true });
    await waitFor(() => manager.partialText(id).includes("클로드") && manager.partialText(id).includes("코덱스"));
    expect((await store.get(id))!.meta.independentFirst).toBe(true);
    const got: StoredEvent[] = [];
    let ended = false;
    await manager.subscribe(id, (e) => got.push(e), () => (ended = true));
    const synth = got.filter((e) => e.type === "text_delta" && e.replace);
    expect(synth.map((e) => e.type === "text_delta" && e.text).sort()).toEqual(["코덱스", "클로드"]);
    expect(new Set(synth.map((e) => e.seq)).size).toBe(2);
    const live = got.at(-1)!.seq;
    expect(synth.every((e) => e.seq > Math.floor(live) && e.seq < Math.floor(live) + 1)).toBe(true);
    await waitFor(() => (g1.release(), g2.release(), ended));
    expect(got.at(-1)).toMatchObject({ type: "session_end", status: "done" });
  });

  it("끝난 세션 subscribe는 리플레이 후 onEnd", async () => {
    const { manager } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.runningId() === null);
    const got: StoredEvent[] = [];
    let ended = false;
    await manager.subscribe(id, (e) => got.push(e), () => (ended = true));
    expect(ended).toBe(true);
    expect(got.at(-1)!.type).toBe("session_end");
  });

  it("없는 세션 subscribe는 null", async () => {
    const { manager } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    expect(await manager.subscribe("nope", () => {})).toBeNull();
  });

  it("stop 후 runningId null, stopped 저장, 새 세션 시작 가능", async () => {
    const gate = new GateAgent("claude");
    const { manager, store } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.partialText(id) !== "");
    expect(manager.stop(id)).toBe(true);
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.meta.status).toBe("stopped");
    const second = await manager.start(input());
    expect(second.id).not.toBe(id);
    manager.stop(second.id);
    await waitFor(() => manager.runningId() === null);
  });

  it("shutdown(서버 종료)은 세션을 interrupted로 기록한다", async () => {
    const gate = new GateAgent("claude");
    const { manager, store } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.partialText(id) !== "");
    await manager.shutdown();
    const rec = await store.get(id);
    expect(rec!.meta.status).toBe("interrupted");
    expect(rec!.events.at(-1)).toMatchObject({ type: "session_end", status: "interrupted" });
    expect(rec!.events.filter((e) => e.type === "session_end")).toHaveLength(1);
  });
});

const say = (text: string, resumeId?: string): AgentEvent[] => [{ type: "text_delta", text }, { type: "final", text, resumeId }];
const fq = { question: "더 파봐", rounds: 1 };

describe("SessionManager.continue", () => {
  async function finished(adapters: Record<string, FakeAgent>) {
    const m = makeManager(adapters);
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    return { ...m, id };
  }

  it("완료 세션에 이어서 followup_start·R2 턴·결론, 상태 done, seq 연속", async () => {
    const { manager, store, id } = await finished({ claude: quick("claude"), codex: quick("codex") });
    await manager.continue(id, fq);
    expect(manager.runningId()).toBe(id);
    await waitFor(() => manager.runningId() === null);
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect(rec.meta.endedAt).toBeDefined();
    const fs = rec.events.findIndex((e) => e.type === "followup_start");
    expect(rec.events[fs]).toMatchObject({ type: "followup_start", question: "더 파봐", rounds: 1, startRound: 2 });
    expect(rec.events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && e.round)).toEqual([1, 1, 2, 2]);
    expect(rec.events.filter((e) => e.type === "session_end")).toHaveLength(2);
    const seqs = rec.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("저장된 resumeId로 resume 호출, meta.resumeIds 저장", async () => {
    const claude = new FakeAgent("claude", (_i, n) => say(`c${n}`, `rc${n}`));
    const codex = new FakeAgent("codex", (_i, n) => say(`x${n}`, `rx${n}`));
    const { manager, store, id } = await finished({ claude, codex });
    const rec = (await store.get(id))!;
    const [s1, s2] = rec.meta.participants.map((p) => p.slotId);
    expect(rec.meta.resumeIds).toEqual({ [s1]: "rc1", [s2]: "rx0" });
    await manager.continue(id, fq);
    await waitFor(() => manager.runningId() === null);
    expect(claude.calls[2].resumeId).toBe("rc1");
    expect(codex.calls[1].resumeId).toBe("rx0");
    expect((await store.get(id))!.meta.resumeIds).toEqual({ [s1]: "rc3", [s2]: "rx1" });
  });

  it("resumeIds 없는 세션(구버전)은 전체 기록 폴백으로 완료", async () => {
    const claude = new FakeAgent("claude", (_i, n) => say(`c${n}`, `rc${n}`));
    const { manager, store, id } = await finished({ claude, codex: quick("codex") });
    delete (await store.get(id))!.meta.resumeIds;
    await manager.continue(id, fq);
    await waitFor(() => manager.runningId() === null);
    expect(claude.calls[2].resumeId).toBeUndefined();
    expect(claude.calls[2].prompt).toContain("전체 기록");
    expect(claude.calls[2].prompt).toContain("c0"); // 원래 토론의 내 발언
    expect((await store.get(id))!.meta.status).toBe("done");
  });

  it("실행 중이면 BusyError, 없는 id면 NotFoundError", async () => {
    const { manager, id } = await finished({ claude: new FakeAgent("claude", (_i, n) => (n < 2 ? say("c") : "hang")), codex: quick("codex") });
    await expect(manager.continue("nope", fq)).rejects.toBeInstanceOf(NotFoundError);
    expect(manager.runningId()).toBeNull();
    const first = manager.continue(id, fq);
    await expect(manager.continue(id, fq)).rejects.toBeInstanceOf(BusyError);
    await first;
    await expect(manager.start(input())).rejects.toBeInstanceOf(BusyError);
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
  });

  it("후속 중지: stopped, result.md는 이전 결론 그대로", async () => {
    const { manager, store, root, id } = await finished({
      claude: new FakeAgent("claude", (_i, n) => (n < 2 ? say(`c${n}`) : "hang")), codex: quick("codex"),
    });
    await manager.continue(id, fq);
    await waitFor(async () => (await store.get(id))!.events.some((e) => e.type === "turn_start" && e.round === 2));
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.meta.status).toBe("stopped");
    expect(readFileSync(join(root, "data", `${id}.result.md`), "utf8")).toBe("c1");
  });

  it("후속 진행 중 subscribe: 이전 session_end 포함 리플레이 후 라이브, 종료 시 onEnd", async () => {
    const gate = new GateAgent("claude");
    const { manager } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => (gate.release(), manager.runningId() === null));
    await manager.continue(id, fq);
    await waitFor(() => manager.partialText(id) === "안녕하세요");
    const got: StoredEvent[] = [];
    let ended = false;
    await manager.subscribe(id, (e) => got.push(e), () => (ended = true));
    const types = got.map((e) => e.type);
    expect(types.indexOf("session_end")).toBeLessThan(types.indexOf("followup_start"));
    expect(got.at(-1)).toMatchObject({ type: "text_delta", replace: true });
    await waitFor(() => (gate.release(), ended));
    expect(got.at(-1)).toMatchObject({ type: "session_end", status: "done" });
    expect(got.filter((e) => e.type === "session_end")).toHaveLength(2);
  });
});

describe("SessionManager 저장 실패", () => {
  it("결론 파일 저장 실패: done 대신 error + session_end failed, 메타 failed, 구독자도 failed", async () => {
    const gate = new GateAgent("claude");
    const { manager, store, root } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    mkdirSync(join(root, "data", `${id}.result.md`)); // 결과 파일 자리를 디렉터리로 막는다
    const got: StoredEvent[] = [];
    await manager.subscribe(id, (e) => got.push(e));
    await waitFor(() => (gate.release(), manager.runningId() === null));
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("failed");
    const ends = rec.events.filter((e) => e.type === "session_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ status: "failed" });
    expect(rec.events.at(-2)).toMatchObject({ type: "error" });
    expect(got.filter((e) => e.type === "session_end").map((e) => e.type === "session_end" && e.status)).toEqual(["failed"]);
  });

  it("reopen 저장 실패: continue reject, 실행 슬롯 해제, 복구 후 재시도 성공", async () => {
    const { manager, store, root } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.runningId() === null);
    const dir = join(root, "data");
    chmodSync(dir, 0o500);
    try {
      await expect(manager.continue(id, fq)).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(manager.runningId()).toBeNull();
    expect((await store.get(id))!.meta.status).toBe("done");
    await manager.continue(id, fq);
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.meta.status).toBe("done");
  });

  it("저장소에 전혀 못 쓰면: 메모리 상태는 failed, 구독자는 failed 종료 수신, 복구 후 후속 가능", async () => {
    const gate = new GateAgent("claude");
    const { manager, store, root } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.partialText(id) !== "");
    const got: StoredEvent[] = [];
    let ended = false;
    await manager.subscribe(id, (e) => got.push(e), () => (ended = true));
    const dir = join(root, "data");
    chmodSync(dir, 0o500);
    try {
      await waitFor(() => (gate.release(), manager.runningId() === null));
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(ended).toBe(true);
    expect(got.at(-1)).toMatchObject({ type: "session_end", status: "failed" });
    expect(got.some((e) => e.type === "error")).toBe(true);
    expect((await store.get(id))!.meta.status).toBe("failed");
    // 다시 열어도(재구독) 같은 실패 종료가 리플레이돼야 화면이 실행 중으로 남지 않는다
    const replay: StoredEvent[] = [];
    await manager.subscribe(id, (e) => replay.push(e));
    expect(replay.at(-1)).toMatchObject({ type: "session_end", status: "failed" });
    expect(replay.at(-1)!.seq).toBe(got.at(-1)!.seq);
    await manager.continue(id, fq);
    await waitFor(() => (gate.release(), manager.runningId() === null));
    expect((await store.get(id))!.meta.status).toBe("done");
  });
});

describe("SessionManager 경계", () => {
  it("resume 실패 후 폴백 중에는 서버 누적 텍스트(재접속 복원용)도 비어 있다", async () => {
    const claude = new FakeAgent("claude", (i, n) => {
      if (n < 2) return say(`c${n}`, `rc${n}`);
      return i.resumeId ? [{ type: "text_delta", text: "망가진" }, { type: "error", message: "resume 실패" }] : "hang";
    });
    const { manager, id } = await (async () => {
      const m = makeManager({ claude, codex: quick("codex") });
      const { id } = await m.manager.start(input());
      await waitFor(() => m.manager.runningId() === null);
      return { ...m, id };
    })();
    await manager.continue(id, fq);
    await waitFor(() => claude.calls.length === 4); // 2번 resume 실패 → 3번 폴백(hang)
    await new Promise((r) => setTimeout(r, 30));
    expect(manager.partialText(id)).toBe("");
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
  });

  it("세션 준비 중 shutdown은 interrupted 종료가 저장될 때까지 기다린다", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const create = store.create.bind(store);
    store.create = async (m) => {
      await gate;
      return create(m);
    };
    const started = manager.start(input());
    let shutDown = false;
    const sd = manager.shutdown().then(() => (shutDown = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(shutDown).toBe(false);
    release();
    const { id } = await started;
    await sd;
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("interrupted");
    expect(rec.events.at(-1)).toMatchObject({ type: "session_end", status: "interrupted" });
  });

  it("후속 준비 중 붙은 구독자는 준비가 실패하면 onEnd로 끊긴다", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.runningId() === null);
    let fail!: (e: Error) => void;
    store.reopen = () => new Promise((_, rej) => (fail = rej));
    const cont = manager.continue(id, fq).catch((e) => e);
    await waitFor(() => fail !== undefined);
    let ended = false;
    await manager.subscribe(id, () => {}, () => (ended = true));
    fail(new Error("디스크 오류"));
    expect(await cont).toBeInstanceOf(Error);
    expect(ended).toBe(true);
    expect(manager.runningId()).toBeNull();
  });

  it("shutdown이 시작되면 새 start·continue를 거부한다", async () => {
    const gate = new GateAgent("claude");
    const { manager } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.partialText(id) !== "");
    const sd = manager.shutdown();
    await expect(manager.start(input())).rejects.toBeInstanceOf(ShuttingDownError);
    await sd;
    expect(manager.runningId()).toBeNull();
    await expect(manager.start(input())).rejects.toBeInstanceOf(ShuttingDownError);
    await expect(manager.continue(id, fq)).rejects.toBeInstanceOf(ShuttingDownError);
    expect(manager.runningId()).toBeNull();
  });

  it("준비 단계가 실패해도 shutdown은 끝난다", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    let fail!: (e: Error) => void;
    store.create = () => new Promise((_, rej) => (fail = rej));
    const started = manager.start(input()).catch((e) => e);
    await new Promise((r) => setTimeout(r, 10));
    const sd = manager.shutdown();
    fail(new Error("디스크 오류"));
    expect(await started).toBeInstanceOf(Error);
    await sd;
    expect(manager.runningId()).toBeNull();
  });
});

describe("필수 이벤트 저장 실패", () => {
  it("turn_end 저장이 실패하면 세션을 done이 아니라 failed로 끝내고 오류를 남긴다", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const append = store.append.bind(store);
    let failed = false;
    store.append = async (id, e) => {
      if (e.type === "turn_end" && !failed) {
        failed = true;
        throw new Error("일시적 쓰기 실패");
      }
      return append(id, e);
    };
    const got: StoredEvent[] = [];
    const { id } = await manager.start(input());
    await manager.subscribe(id, (e) => got.push(e));
    await waitFor(() => manager.runningId() === null);
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("failed");
    expect(rec.events.some((e) => e.type === "error" && e.message.includes("저장 실패"))).toBe(true);
    expect(got.at(-1)).toMatchObject({ type: "session_end", status: "failed" });
  });
});

describe("저장 실패 뒤 대기 이벤트", () => {
  it("followup_start 저장이 실패하면 뒤에 쌓인 발언 이벤트를 기록하지 않는다 (질문 없는 답변 방지)", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.runningId() === null);
    const before = (await store.get(id))!.events.length;
    const append = store.append.bind(store);
    store.append = async (sid, e) => {
      if (e.type === "followup_start") {
        await new Promise((r) => setTimeout(r, 50));
        throw new Error("일시적 쓰기 실패");
      }
      return append(sid, e);
    };
    await manager.continue(id, fq);
    await waitFor(() => manager.runningId() === null);
    const seg = (await store.get(id))!.events.slice(before);
    expect(seg.some((e) => e.type === "turn_start" || e.type === "turn_end")).toBe(false);
    expect(seg.at(-1)).toMatchObject({ type: "session_end", status: "failed" });
  });
});

describe("SessionManager.conclude", () => {
  it("이전 run의 결론 요청이 다음 run으로 새지 않는다", async () => {
    const gate = new GateAgent("claude");
    const { manager, store } = makeManager({ claude: gate, codex: quick("codex") });
    /** 게이트가 대기 등록하기 전에 release하면 신호가 사라지므로 조건이 될 때까지 반복한다 */
    const pump = (cond: () => boolean) => waitFor(() => { gate.release(); return cond(); });
    const first = await manager.start(input(2));
    expect(manager.conclude(first.id)).toBe(true);
    await pump(() => manager.runningId() === null);
    expect(gate.calls).toBe(2); // 첫 발언 + 결론
    const second = await manager.start(input(2));
    await pump(() => manager.runningId() === null);
    const rec = await store.get(second.id);
    expect(rec!.events.filter((e) => e.type === "turn_start")).toHaveLength(4);
    expect(rec!.events.some((e) => e.type === "rounds_end")).toBe(false);
  });

  it("실행 중이 아닌 id면 false", () => {
    const { manager } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    expect(manager.conclude("nope")).toBe(false);
  });
});

describe("SessionManager.retry", () => {
  /** codex 두 번째 호출(R2)에서 끊기는 2라운드 세션 */
  async function failedAtR2() {
    let codexDown = true;
    const claude = new FakeAgent("claude", (_i, n) => [{ type: "final", text: `c${n}` }]);
    const codex = new FakeAgent("codex", (_i, n) => (n === 1 && codexDown ? [{ type: "error", message: "연결 끊김" }] : [{ type: "final", text: `x${n}` }]));
    const m = makeManager({ claude, codex });
    const { id } = await m.manager.start(input(2));
    await waitFor(() => m.manager.runningId() === null);
    expect((await m.store.get(id))!.meta.status).toBe("failed");
    codexDown = false;
    return { ...m, id, claude, codex };
  }

  it("끊긴 발언부터: 끝난 발언은 다시 부르지 않고 done, retry_start 기록", async () => {
    const { manager, store, id, claude, codex } = await failedAtR2();
    const callsBefore = claude.calls.length;
    await manager.retry(id, "resume");
    await waitFor(() => manager.runningId() === null);
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect(rec.events.find((e) => e.type === "retry_start")).toMatchObject({ round: 2, mode: "resume" });
    // 재시도 뒤 호출: codex R2 1회 + claude 결론 1회
    expect(codex.calls.length).toBe(3);
    expect(claude.calls.length - callsBefore).toBe(1);
  });

  it("여기까지로 결론: 발언 없이 결론만", async () => {
    const { manager, store, id, codex } = await failedAtR2();
    await manager.retry(id, "conclude");
    await waitFor(() => manager.runningId() === null);
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect(codex.calls.length).toBe(2);
    expect(rec.events.at(-1)).toMatchObject({ type: "session_end", status: "done" });
  });

  it("재시도 뒤 후속 질문도 이어진다 (기록 복원)", async () => {
    const { manager, store, id } = await failedAtR2();
    await manager.retry(id, "resume");
    await waitFor(() => manager.runningId() === null);
    await manager.continue(id, { question: "더", rounds: 1 });
    await waitFor(() => manager.runningId() === null);
    const rec = (await store.get(id))!;
    expect(rec.events.findLast((e) => e.type === "followup_start")).toMatchObject({ startRound: 3 });
    expect(rec.meta.status).toBe("done");
  });

  it("완료 세션은 재시도 불가", async () => {
    const m = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    await expect(m.manager.retry(id, "resume")).rejects.toBeInstanceOf(RetryNotAllowedError);
    expect(m.manager.runningId()).toBeNull();
  });

  it("없는 세션 NotFoundError", async () => {
    const m = makeManager({ claude: quick("claude"), codex: quick("codex") });
    await expect(m.manager.retry("nope", "resume")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("SessionManager 보관·삭제", () => {
  const fq2 = { question: "더", rounds: 1 };
  const local: AgentConfig = { id: "local", displayName: "Local", color: "#000", avatar: "L", adapter: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", model: "m" };
  const withLocal = (adapters: Record<string, FakeAgent | GateAgent>) => makeManager({ configs: () => [...cfgs, local], adapters: () => adapters });
  async function done(adapters: Record<string, FakeAgent | GateAgent> = { claude: quick("claude"), codex: quick("codex") }) {
    const m = withLocal(adapters);
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    return { ...m, id };
  }

  it("delete: 작업 폴더·세션 json·result.md 삭제, 다른 세션 폴더는 그대로", async () => {
    const { manager, store, root, id } = await done();
    mkdirSync(join(root, "ws", "other"));
    expect(existsSync(join(root, "data", `${id}.result.md`))).toBe(true);
    await manager.delete(id);
    expect(existsSync(join(root, "ws", id))).toBe(false);
    expect(existsSync(join(root, "data", `${id}.json`))).toBe(false);
    expect(existsSync(join(root, "data", `${id}.result.md`))).toBe(false);
    expect(existsSync(join(root, "ws", "other"))).toBe(true);
    expect(await store.get(id)).toBeNull();
  });

  it("delete: openai-compat 슬롯 resumeId의 대화 기록만 삭제, 다른 슬롯·이상한 resumeId는 건드리지 않음", async () => {
    const { manager, store, root } = withLocal({});
    const ps = [
      { slotId: "s1", agentId: "local", role: "proposer" as const, label: "L" },
      { slotId: "s2", agentId: "claude", role: "critic" as const, label: "C" },
      { slotId: "s3", agentId: "local", role: "free" as const, label: "L2" },
    ];
    await store.create({ id: "x1", topic: "t", participants: ps, rounds: 1, status: "done", createdAt: "2026-01-01T00:00:00Z" });
    await store.setResumeId("x1", "s1", "t1");
    await store.setResumeId("x1", "s2", "t2");
    await store.setResumeId("x1", "s3", "../escape");
    mkdirSync(join(root, "threads"));
    for (const f of ["threads/t1.json", "threads/t2.json", "escape.json"]) writeFileSync(join(root, f), "[]");
    await manager.delete("x1");
    expect(existsSync(join(root, "threads", "t1.json"))).toBe(false);
    expect(existsSync(join(root, "threads", "t2.json"))).toBe(true);
    expect(existsSync(join(root, "escape.json"))).toBe(true);
  });

  it("delete·archive: 진행 중 세션은 BusyError, 파일 그대로", async () => {
    const gate = new GateAgent("claude");
    const { manager, root } = withLocal({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    await expect(manager.delete(id)).rejects.toBeInstanceOf(BusyError);
    await expect(manager.archive(id, true)).rejects.toBeInstanceOf(BusyError);
    expect(existsSync(join(root, "data", `${id}.json`))).toBe(true);
    expect(existsSync(join(root, "ws", id))).toBe(true);
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
  });

  it("delete: 후속 질문 준비 중(자리 점유 직후)이면 BusyError", async () => {
    const { manager, id } = await done();
    const pending = manager.continue(id, fq2);
    await expect(manager.delete(id)).rejects.toBeInstanceOf(BusyError);
    await pending;
    await waitFor(() => manager.runningId() === null);
  });

  it("삭제 진행 중엔 continue·retry BusyError, subscribe null", async () => {
    const { manager, store, id } = await done();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = store.remove.bind(store);
    vi.spyOn(store, "remove").mockImplementation(async (rid) => {
      await gate;
      return orig(rid);
    });
    const deleting = manager.delete(id);
    await expect(manager.continue(id, fq2)).rejects.toBeInstanceOf(BusyError);
    await expect(manager.retry(id, "resume")).rejects.toBeInstanceOf(BusyError);
    await expect(manager.archive(id, true)).rejects.toBeInstanceOf(BusyError);
    expect(await manager.subscribe(id, () => {})).toBeNull();
    release();
    await deleting;
    expect(await store.get(id)).toBeNull();
  });

  it("archive: 끝난 세션 보관·해제", async () => {
    const { manager, id } = await done();
    expect((await manager.archive(id, true)).archived).toBe(true);
    expect((await manager.archive(id, false)).archived).toBeUndefined();
  });

  it("없는 id → NotFoundError", async () => {
    const { manager } = withLocal({});
    await expect(manager.delete("nope")).rejects.toBeInstanceOf(NotFoundError);
    await expect(manager.archive("nope", true)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("runSession이 어댑터에 threadScope = 세션 id를 넘긴다", async () => {
    const scopes: (string | undefined)[] = [];
    const spy: AgentAdapter = {
      id: "claude", checkStatus: async () => ({ state: "ok" }),
      async *run(i) { scopes.push(i.threadScope); yield { type: "final", text: "x" }; },
    };
    const { manager } = withLocal({ claude: spy as any, codex: quick("codex") });
    const { id } = await manager.start(input());
    await waitFor(() => manager.runningId() === null);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every((s) => s === id)).toBe(true);
  });

  it("delete: threadsDir/<세션id>/ 폴더째 삭제 (폴백으로 교체된 옛 기록 포함)", async () => {
    const { manager, root, id } = await done();
    mkdirSync(join(root, "threads", id), { recursive: true });
    mkdirSync(join(root, "threads", "other"), { recursive: true });
    for (const f of [`${id}/old.json`, `${id}/new.json`, "other/keep.json"]) writeFileSync(join(root, "threads", f), "[]");
    await manager.delete(id);
    expect(existsSync(join(root, "threads", id))).toBe(false);
    expect(existsSync(join(root, "threads", "other", "keep.json"))).toBe(true);
  });

  it("부분 삭제 실패: deletePending이 남아 continue·retry·archive Busy (재시작 후에도), 다시 delete는 성공", async () => {
    const { manager, store, root, id } = await done();
    vi.spyOn(store, "remove").mockRejectedValueOnce(new Error("EACCES"));
    await expect(manager.delete(id)).rejects.toThrow("EACCES");
    expect(existsSync(join(root, "ws", id))).toBe(false);
    expect((await store.get(id))!.meta.deletePending).toBe(true);
    await expect(manager.continue(id, fq2)).rejects.toBeInstanceOf(BusyError);
    await expect(manager.retry(id, "resume")).rejects.toBeInstanceOf(BusyError);
    await expect(manager.archive(id, true)).rejects.toBeInstanceOf(BusyError);
    const restarted = makeManagerAt(root);
    await expect(restarted.manager.continue(id, fq2)).rejects.toBeInstanceOf(BusyError);
    await restarted.manager.delete(id);
    expect(await restarted.store.get(id)).toBeNull();
  });

  it("deletePending 저장 실패면 아무 파일도 지우지 않는다", async () => {
    const { manager, root, id } = await done();
    chmodSync(join(root, "data"), 0o500);
    try {
      await expect(manager.delete(id)).rejects.toThrow();
    } finally {
      chmodSync(join(root, "data"), 0o700);
    }
    expect(existsSync(join(root, "ws", id))).toBe(true);
    await manager.continue(id, fq2);
    await waitFor(() => manager.runningId() === null);
  });
});

describe("SessionManager.addDirective", () => {
  /** 게이트가 대기 등록하기 전에 release하면 신호가 사라지므로 조건이 될 때까지 반복한다 */
  const pumpUntil = (gate: GateAgent, cond: () => boolean | Promise<boolean>) => waitFor(async () => { gate.release(); return cond(); });

  it("진행 중이면 대기 건수를 돌려주고, 다음 턴 직전에 directive 이벤트로 저장해 그 턴에 전달한다", async () => {
    const gate = new GateAgent("claude");
    const codex = quick("codex");
    const { manager, store } = makeManager({ claude: gate, codex });
    const { id } = await manager.start(input(1));
    expect(manager.addDirective(id, "X")).toBe(1);
    expect(manager.addDirective(id, "Y")).toBe(2);
    await pumpUntil(gate, () => manager.runningId() === null);
    const ev = (await store.get(id))!.events;
    const kinds = ev.filter((e) => e.type === "directive" || e.type === "turn_start").map((e) => (e.type === "directive" ? e.text : e.type));
    expect(kinds).toEqual(["turn_start", "X", "Y", "turn_start"]);
    expect(codex.calls[0].prompt).toMatch(/📣 사용자 지시: X[\s\S]*📣 사용자 지시: Y/);
  });

  it("결론 정리가 시작되면 null", async () => {
    const gate = new GateAgent("claude");
    const { manager, store } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input(1));
    await pumpUntil(gate, async () => !!(await store.get(id))!.events.some((e) => e.type === "summary_start"));
    expect(manager.addDirective(id, "늦은 지시")).toBeNull();
    await pumpUntil(gate, () => manager.runningId() === null);
    expect((await store.get(id))!.events.some((e) => e.type === "directive")).toBe(false);
  });

  it("중지 요청 직후(정리 전)에도 null", async () => {
    const gate = new GateAgent("claude");
    const { manager } = makeManager({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input(1));
    expect(manager.stop(id)).toBe(true);
    expect(manager.runningId()).toBe(id); // 아직 정리 중
    expect(manager.addDirective(id, "X")).toBeNull();
    await waitFor(() => manager.runningId() === null);
  });

  it("다른 id·끝난 세션이면 null", async () => {
    const { manager } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    expect(manager.addDirective("nope", "X")).toBeNull();
    const { id } = await manager.start(input(1));
    await waitFor(() => manager.runningId() === null);
    expect(manager.addDirective(id, "X")).toBeNull();
  });

  it("중지된 실행의 대기 지시는 다음 실행으로 새지 않는다", async () => {
    const gate = new GateAgent("claude");
    const { manager, store } = makeManager({ claude: gate, codex: quick("codex") });
    const first = await manager.start(input(1));
    expect(manager.addDirective(first.id, "X")).toBe(1);
    manager.stop(first.id);
    await waitFor(() => manager.runningId() === null);
    const second = await manager.start(input(1));
    await pumpUntil(gate, () => manager.runningId() === null);
    for (const id of [first.id, second.id]) expect((await store.get(id))!.events.some((e) => e.type === "directive")).toBe(false);
  });
});

describe("SessionManager 라운드마다 확인", () => {
  const confirmInput = () => ({ ...input(), rounds: 50, confirmEachRound: true });
  const pauses = async (store: ReturnType<typeof makeManager>["store"], id: string) =>
    (await store.get(id))!.events.filter((e) => e.type === "round_pause").length;

  it("멈춤 중 nextRound → 다음 라운드, conclude → 결론 후 done. 다른 id·끝난 세션은 false", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(confirmInput());
    expect(manager.nextRound("nope", 1)).toBe(false);
    await waitFor(async () => (await pauses(store, id)) === 1);
    expect(manager.nextRound(id, 1)).toBe(true);
    await waitFor(async () => (await pauses(store, id)) === 2);
    expect(manager.conclude(id)).toBe(true);
    await waitFor(() => manager.runningId() === null);
    const rec = (await store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect(rec.events[0]).toMatchObject({ type: "session_start", rounds: 50, confirmEachRound: true });
    expect(rec.events.filter((e) => e.type === "turn_start")).toHaveLength(4);
    expect(rec.events.find((e) => e.type === "rounds_end")).toMatchObject({ reason: "user", round: 2 });
    expect(manager.nextRound(id, 2)).toBe(false);
  });

  it("nextRound는 화면이 본 라운드가 지금 멈춘 라운드와 같을 때만 (예전 화면의 계속 거부), 중지 뒤엔 false", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(confirmInput());
    await waitFor(async () => (await pauses(store, id)) === 1);
    expect(manager.nextRound(id, 1)).toBe(true);
    await waitFor(async () => (await pauses(store, id)) === 2);
    expect(manager.nextRound(id, 1)).toBe(false); // R1을 보던 화면이 R2 멈춤을 풀면 안 된다
    expect(manager.stop(id)).toBe(true);
    expect(manager.nextRound(id, 2)).toBe(false); // 중지 요청 뒤 정리 중
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.events.filter((e) => e.type === "turn_start")).toHaveLength(4);
  });

  it("멈춤 중 stop → stopped, 실행 자리 해제", async () => {
    const { manager, store } = makeManager({ claude: quick("claude"), codex: quick("codex") });
    const { id } = await manager.start(confirmInput());
    await waitFor(async () => (await pauses(store, id)) === 1);
    expect(manager.stop(id)).toBe(true);
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.meta.status).toBe("stopped");
  });

  it("멈춤 중 지시 접수, 계속하면 다음 라운드 첫 턴에 전달", async () => {
    const claude = quick("claude");
    const { manager, store } = makeManager({ claude, codex: quick("codex") });
    const { id } = await manager.start(confirmInput());
    await waitFor(async () => (await pauses(store, id)) === 1);
    expect(manager.addDirective(id, "보안 위주로")).toBe(1);
    manager.nextRound(id, 1);
    await waitFor(async () => (await pauses(store, id)) === 2);
    expect(claude.calls[1].prompt).toContain("📣 사용자 지시: 보안 위주로");
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
  });

  it("멈춤 중 서버 종료 → interrupted, 재시작 후 재시도는 R2부터 다시 멈춘다", async () => {
    const agents = { claude: quick("claude"), codex: quick("codex") };
    const { manager, store, root } = makeManager(agents);
    const { id } = await manager.start(confirmInput());
    await waitFor(async () => (await pauses(store, id)) === 1);
    await manager.shutdown();
    expect((await store.get(id))!.meta.status).toBe("interrupted");
    const restarted = makeManager(agents, root);
    await restarted.manager.retry(id, "resume");
    await waitFor(async () => (await pauses(restarted.store, id)) === 2);
    const ev = (await restarted.store.get(id))!.events;
    const after = ev.slice(ev.findIndex((e) => e.type === "retry_start"));
    expect(after.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && e.round)).toEqual([2, 2]);
    expect(after.at(-1)).toEqual(expect.objectContaining({ type: "round_pause", round: 2 }));
    restarted.manager.stop(id);
    await waitFor(() => restarted.manager.runningId() === null);
  });
});
