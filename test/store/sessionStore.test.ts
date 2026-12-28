import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../server/store/sessionStore.ts";
import type { SessionMeta } from "../../server/types.ts";

const newStore = () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  return { dir, store: new SessionStore(dir) };
};
const meta = (id: string, createdAt: string, status: SessionMeta["status"] = "running"): SessionMeta => ({
  id, topic: "주제", participants: [], rounds: 3, status, createdAt,
});

describe("SessionStore", () => {
  it("append: seq 단조 증가, text_delta는 저장하지 않지만 seq는 부여", async () => {
    const { store } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z"));
    const e1 = await store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "x" });
    const d = await store.append("a", { type: "text_delta", slotId: "s1", text: "y" });
    const e2 = await store.append("a", { type: "turn_end", slotId: "s2", round: 1, text: "z" });
    expect([e1.seq, d.seq, e2.seq]).toEqual([1, 2, 3]);
    const rec = await store.get("a");
    expect(rec!.events.map((e) => e.seq)).toEqual([1, 3]);
    expect(typeof rec!.events[0].ts).toBe("string");
  });

  it("finish: 상태·종료시각 갱신, result.md 작성", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z"));
    await store.finish("a", "done", "# 결론");
    const rec = await store.get("a");
    expect(rec!.meta.status).toBe("done");
    expect(rec!.meta.endedAt).toBeTruthy();
    expect(readFileSync(join(dir, "a.result.md"), "utf8")).toBe("# 결론");
  });

  it("list는 최신순, 없는 id는 null", async () => {
    const { store } = newStore();
    await store.create(meta("old", "2026-01-01T00:00:00Z"));
    await store.create(meta("new", "2026-02-01T00:00:00Z"));
    expect((await store.list()).map((m) => m.id)).toEqual(["new", "old"]);
    expect(await store.get("nope")).toBeNull();
  });

  it("markInterrupted: running만 interrupted로", async () => {
    const { store } = newStore();
    await store.create(meta("r1", "2026-01-01T00:00:00Z"));
    await store.create(meta("r2", "2026-01-02T00:00:00Z"));
    await store.create(meta("d", "2026-01-03T00:00:00Z", "done"));
    expect(await store.markInterrupted()).toBe(2);
    expect((await store.get("r1"))!.meta.status).toBe("interrupted");
    // 상세 화면·SSE도 종료를 알 수 있도록 이벤트 로그에 session_end를 남긴다
    expect((await store.get("r1"))!.events.at(-1)).toMatchObject({ type: "session_end", status: "interrupted" });
    expect((await store.get("d"))!.meta.status).toBe("done");
  });

  it("동시 append 20회도 손상 없이 저장", async () => {
    const { store } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z"));
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.append("a", { type: "turn_end", slotId: "s", round: 1, text: `${i}` })));
    const rec = await store.get("a");
    expect(rec!.events).toHaveLength(20);
    expect(rec!.events.map((e) => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("경로 조작 id는 거부", async () => {
    const { store } = newStore();
    expect(await store.get("../etc/passwd")).toBeNull();
  });
});

describe("SessionStore 재개", () => {
  it("reopen: running, endedAt 없음, 디스크 반영", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론");
    await store.reopen("a");
    const fresh = await new SessionStore(dir).get("a");
    expect(fresh!.meta.status).toBe("running");
    expect(fresh!.meta.endedAt).toBeUndefined();
  });

  it("setResumeId: 슬롯별 누적·덮어쓰기, 디스크 반영", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.setResumeId("a", "s1", "r1");
    await store.setResumeId("a", "s2", "r2");
    await store.setResumeId("a", "s1", "r3");
    expect((await new SessionStore(dir).get("a"))!.meta.resumeIds).toEqual({ s1: "r3", s2: "r2" });
  });

  it("reopen 후 append seq가 이어진다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "x" });
    await store.finish("a", "done");
    const s2 = new SessionStore(dir);
    await s2.reopen("a");
    const e = await s2.append("a", { type: "turn_end", slotId: "s1", round: 2, text: "y" });
    expect(e.seq).toBe(3); // turn_end(1) + finish의 session_end(2) 다음
  });

  it("finish(result 없음)는 기존 result.md 유지", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론1");
    await store.reopen("a");
    await store.finish("a", "stopped");
    expect(readFileSync(join(dir, "a.result.md"), "utf8")).toBe("결론1");
  });
});

describe("SessionStore 종료·저장 실패", () => {
  it("finish: session_end 이벤트를 같은 쓰기로 기록하고 돌려준다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "x" });
    const end = await store.finish("a", "done", "결론");
    expect(end).toMatchObject({ type: "session_end", status: "done", result: "결론", seq: 2 });
    const fresh = (await new SessionStore(dir).get("a"))!;
    expect(fresh.events.at(-1)).toMatchObject({ type: "session_end", status: "done", result: "결론" });
    expect(fresh.meta.status).toBe("done");
  });

  it("finish: 결과 파일 쓰기 실패면 reject, 캐시·디스크의 상태·이벤트는 그대로", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    mkdirSync(join(dir, "a.result.md")); // 디렉터리라 결과 파일로 교체할 수 없다
    await expect(store.finish("a", "done", "결론")).rejects.toThrow();
    const rec = (await store.get("a"))!;
    expect(rec.meta.status).toBe("running");
    expect(rec.events.some((e) => e.type === "session_end")).toBe(false);
    expect((await new SessionStore(dir).get("a"))!.meta.status).toBe("running");
    // 결과 없이 failed로 마무리하는 건 가능해야 한다
    await expect(store.finish("a", "failed")).resolves.toMatchObject({ type: "session_end", status: "failed" });
  });

  it("finish: 결과 파일은 임시 파일 → rename으로 교체 (실패해도 기존 결론 보존)", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론1");
    await store.reopen("a");
    chmodSync(dir, 0o500);
    try {
      await expect(store.finish("a", "done", "결론2")).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readFileSync(join(dir, "a.result.md"), "utf8")).toBe("결론1");
  });

  it("reopen: 저장 실패면 reject, 캐시 상태·endedAt 유지, 복구 후 재시도 가능", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론");
    const endedAt = (await store.get("a"))!.meta.endedAt;
    chmodSync(dir, 0o500);
    try {
      await expect(store.reopen("a")).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    const rec = (await store.get("a"))!;
    expect(rec.meta.status).toBe("done");
    expect(rec.meta.endedAt).toBe(endedAt);
    await store.reopen("a");
    expect((await store.get("a"))!.meta.status).toBe("running");
  });

  it("markInterrupted: session_end는 세션당 하나", async () => {
    const { store } = newStore();
    await store.create(meta("r1", "2026-01-01"));
    await store.markInterrupted();
    expect((await store.get("r1"))!.events.filter((e) => e.type === "session_end")).toHaveLength(1);
  });

  it("finish: 결과 파일 교체 후 세션 JSON 저장이 실패하면 직전 결론 파일을 복원한다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론1");
    await store.reopen("a");
    mkdirSync(join(dir, `a.json.${process.pid}.tmp`)); // 세션 JSON 임시 파일 자리를 막는다
    await expect(store.finish("a", "done", "결론2")).rejects.toThrow();
    expect(readFileSync(join(dir, "a.result.md"), "utf8")).toBe("결론1");
    expect(readdirSync(dir).filter((f) => f.startsWith("a.result.md."))).toEqual([]);
  });

  it("finish: 이전 결론이 없었으면 JSON 저장 실패 시 결과 파일도 남기지 않는다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    mkdirSync(join(dir, `a.json.${process.pid}.tmp`));
    await expect(store.finish("a", "done", "결론1")).rejects.toThrow();
    expect(existsSync(join(dir, "a.result.md"))).toBe(false);
  });
});

describe("reconcileResults (결론 파일 교체 직후 강제 종료 복구)", () => {
  it("JSON의 마지막 확정 결론과 다른 결론 파일은 확정본으로 되돌린다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론1");
    // 후속 결론 파일만 교체되고 JSON 저장 전에 프로세스가 죽은 상황
    writeFileSync(join(dir, "a.result.md"), "미확정 결론");
    const fresh = new SessionStore(dir);
    expect(await fresh.reconcileResults()).toBe(1);
    expect(readFileSync(join(dir, "a.result.md"), "utf8")).toBe("결론1");
  });

  it("확정된 결론이 없는데 남은 결론 파일은 지운다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    writeFileSync(join(dir, "a.result.md"), "미확정 결론");
    expect(await new SessionStore(dir).reconcileResults()).toBe(1);
    expect(existsSync(join(dir, "a.result.md"))).toBe(false);
  });

  it("일치하면 건드리지 않는다, 결과 없이 끝난 후속 뒤에도 직전 확정 결론 기준", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    await store.finish("a", "done", "결론1");
    await store.reopen("a");
    await store.finish("a", "stopped");
    expect(await new SessionStore(dir).reconcileResults()).toBe(0);
    expect(readFileSync(join(dir, "a.result.md"), "utf8")).toBe("결론1");
  });
});

describe("append 저장 실패", () => {
  it("쓰기 실패한 이벤트는 캐시에 남지 않아 다음 저장에 섞여 들어가지 않는다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01"));
    chmodSync(dir, 0o500);
    try {
      await expect(store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "실패" })).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    await store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "성공" });
    const texts = (r: any) => r.events.map((e: any) => e.text);
    expect(texts((await store.get("a"))!)).toEqual(["성공"]);
    expect(texts((await new SessionStore(dir).get("a"))!)).toEqual(["성공"]);
  });
});

describe("세션 id 대소문자", () => {
  it("대소문자만 다른 id로는 기존 기록을 열지 않는다 (대소문자 무시 파일 시스템에서 같은 파일을 두 캐시가 덮어쓰는 것 방지)", async () => {
    const { store, dir } = newStore();
    await store.create(meta("abcDEF", "2026-01-01"));
    const fresh = new SessionStore(dir);
    expect(await fresh.get("ABCdef")).toBeNull();
    expect(await fresh.get("abcDEF")).not.toBeNull();
    await expect(fresh.append("ABCdef", { type: "error", message: "x" })).rejects.toThrow();
  });
});

describe("SessionStore 보관·삭제", () => {
  it("setArchived: true면 저장(재로드해도 유지), false면 키 제거", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z", "done"));
    expect((await store.setArchived("a", true)).archived).toBe(true);
    expect((await new SessionStore(dir).get("a"))!.meta.archived).toBe(true);
    await store.setArchived("a", false);
    expect("archived" in (await new SessionStore(dir).get("a"))!.meta).toBe(false);
  });

  it("setArchived: 디스크 저장 실패면 캐시 그대로", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z", "done"));
    chmodSync(dir, 0o500);
    try {
      await expect(store.setArchived("a", true)).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect((await store.get("a"))!.meta.archived).toBeUndefined();
  });

  it("remove: json·result.md 삭제, 캐시 제거, list에서 빠짐, get null", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z"));
    await store.create(meta("b", "2026-01-02T00:00:00Z"));
    await store.finish("a", "done", "# 결론");
    expect(await store.remove("a")).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["b.json"]);
    expect(await store.get("a")).toBeNull();
    expect((await store.list()).map((m) => m.id)).toEqual(["b"]);
  });

  it("remove: 없는 id·잘못된 id·대소문자 다른 id는 false, 파일 그대로", async () => {
    const { store, dir } = newStore();
    await store.create(meta("abc", "2026-01-01T00:00:00Z", "done"));
    await store.finish("abc", "done", "결론");
    const fresh = new SessionStore(dir);
    for (const id of ["nope", "../abc", "a.b", "ABC", ""]) expect(await fresh.remove(id)).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["abc.json", "abc.result.md"]);
    expect(await fresh.get("abc")).not.toBeNull();
  });

  it("remove: 디렉터리 쓰기 금지면 reject, json·get 그대로, 권한 복구 후 재시도 성공", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z"));
    await store.finish("a", "done", "결론");
    chmodSync(dir, 0o500);
    try {
      await expect(store.remove("a")).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(existsSync(join(dir, "a.json"))).toBe(true);
    expect(await store.get("a")).not.toBeNull();
    expect(await store.remove("a")).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("setDeletePending: 저장(재로드해도 유지), 저장 실패면 캐시 그대로", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z", "done"));
    await store.create(meta("b", "2026-01-01T00:00:00Z", "done"));
    await store.setDeletePending("a");
    expect((await new SessionStore(dir).get("a"))!.meta.deletePending).toBe(true);
    chmodSync(dir, 0o500);
    try {
      await expect(store.setDeletePending("b")).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect((await store.get("b"))!.meta.deletePending).toBeUndefined();
  });

  it("reconcileResults: 삭제 시작 표시(deletePending)가 있는 세션은 결론 파일을 되살리지 않는다", async () => {
    const { store, dir } = newStore();
    await store.create(meta("a", "2026-01-01T00:00:00Z"));
    await store.finish("a", "done", "결론");
    await store.setDeletePending("a");
    rmSync(join(dir, "a.result.md"));
    expect(await new SessionStore(dir).reconcileResults()).toBe(0);
    expect(existsSync(join(dir, "a.result.md"))).toBe(false);
  });
});

describe("캐시·디스크 일치 (토론 2gzWLCNsnS)", () => {
  it("create 저장이 실패하면 캐시에도 세션이 남지 않는다", async () => {
    const { store, dir } = newStore();
    chmodSync(dir, 0o500);
    try {
      await expect(store.create(meta("a", "2026-01-01"))).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(await store.get("a")).toBeNull();
    await expect(store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "x" })).rejects.toThrow();
    expect(await new SessionStore(dir).get("a")).toBeNull();
  });

  it("캐시가 빈 상태에서 동시에 append해도 두 이벤트가 모두 남는다", async () => {
    const { dir } = newStore();
    await new SessionStore(dir).create(meta("a", "2026-01-01"));
    const store = new SessionStore(dir);
    await Promise.all([
      store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "A" }),
      store.append("a", { type: "turn_end", slotId: "s2", round: 1, text: "B" }),
    ]);
    const texts = (r: any) => r.events.map((e: any) => e.text).sort();
    expect(texts((await store.get("a"))!)).toEqual(["A", "B"]);
    expect(texts((await new SessionStore(dir).get("a"))!)).toEqual(["A", "B"]);
  });

  it("캐시가 빈 상태의 append와 get이 겹쳐도 저장된 이벤트가 캐시에서 빠지지 않는다", async () => {
    const { dir } = newStore();
    await new SessionStore(dir).create(meta("a", "2026-01-01"));
    const store = new SessionStore(dir);
    await Promise.all([store.append("a", { type: "turn_end", slotId: "s1", round: 1, text: "A" }), store.get("a")]);
    await store.append("a", { type: "turn_end", slotId: "s1", round: 2, text: "B" });
    const texts = (r: any) => r.events.map((e: any) => e.text);
    expect(texts((await new SessionStore(dir).get("a"))!)).toEqual(["A", "B"]);
  });
});
