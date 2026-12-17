import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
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
