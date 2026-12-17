import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BusyError } from "../../server/sessionManager.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import { GateAgent, input, makeManager, waitFor } from "./helpers.ts";
import type { StoredEvent } from "../../server/types.ts";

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
