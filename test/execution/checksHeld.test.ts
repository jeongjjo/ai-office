// 자손 정리 실패: 자리·사본을 쥔 채 남고, 중지가 정리를 다시 시도한다 (실제 실패는 재현이 어려워 실행·정리를 mock)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ reaps: [] as boolean[], cleanupOk: false }));
vi.mock("../../server/execution/check/copy.ts", async (orig) => ({
  ...(await orig<typeof import("../../server/execution/check/copy.ts")>()),
  prepareCheckCopy: async (i: { runId: string }) => ({ runId: i.runId }),
}));
vi.mock("../../server/execution/check/selfCheck.ts", () => ({ selfCheck: async () => ({ ok: true, failures: [] }) }));
vi.mock("../../server/execution/check/run.ts", async (orig) => ({
  ...(await orig<typeof import("../../server/execution/check/run.ts")>()),
  runCheck: async () => ({ outcome: "passed", durationMs: 1, outputBytes: 0, truncated: false, tail: "", cleanup: { ok: h.cleanupOk, code: h.cleanupOk ? 0 : 4, events: [], groupKilled: true } }),
}));
vi.mock("../../server/execution/check/stale.ts", async (orig) => ({
  ...(await orig<typeof import("../../server/execution/check/stale.ts")>()),
  reapCheckRun: async (_r: string, id: string, runId: string) => ({ id, runId, cleaned: h.reaps.shift() ?? false }),
}));

const { FakeAgent } = await import("../../server/agents/fake.ts");
const { BusyError } = await import("../../server/sessionManager.ts");
const { PLAN_PROMPT_PREFIX } = await import("../../server/execution/prompts.ts");
const { makeManager, waitFor } = await import("../server/helpers.ts");
const { makeEnv } = await import("./helpers.ts");
import type { AgentEvent, StoredEvent } from "../../server/types.ts";

const PLAN = "## 목표\nb\n\n## 변경할 파일\n- `lib/b.ts`\n\n## 구현 단계\n1. 수정\n\n## 검증 방법\n- 확인\n";
let env: ReturnType<typeof makeEnv>;
beforeEach(() => {
  env = makeEnv();
  rmSync(join(env.src, "node_modules"), { recursive: true, force: true });
  writeFileSync(join(env.src, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", scripts: { test: "node -e 0" } }));
  writeFileSync(join(env.src, "package-lock.json"), JSON.stringify({ name: "p", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "p", version: "1.0.0" } } }));
});
afterEach(() => { env.cleanup(); h.cleanupOk = false; });

describe.runIf(process.platform === "darwin")("정리 실패로 쥔 자리", () => {
  it("passed여도 통과로 안 치고, 자리를 쥔 채 중지로 재시도 → 성공하면 놓는다", async () => {
    const claude = new FakeAgent("claude", (input): AgentEvent[] => {
      if (input.prompt.startsWith(PLAN_PROMPT_PREFIX)) return [{ type: "final", text: PLAN }];
      if (input.execution?.role === "implementer") writeFileSync(join(input.cwd, "lib", "b.ts"), "3\n");
      return [{ type: "final", text: "ok" }];
    });
    const codex = new FakeAgent("codex", (input): AgentEvent[] => [{ type: "final", text: input.prompt.startsWith(PLAN_PROMPT_PREFIX) ? PLAN : "- 없음" }]);
    const s = makeManager({ claude, codex }, mkdtempSync(join(tmpdir(), "held-")), { execRoot: env.root });
    const { id } = await s.manager.startExecution({ requirement: "b", projectDir: env.src, implementer: "claude", reviewer: "codex" });
    await waitFor(() => s.manager.runningId() === null);
    const ready = (await s.store.get(id))!.events.find((e) => e.type === "plan_ready") as Extract<StoredEvent, { type: "plan_ready" }>;
    await s.manager.approve(id, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    await waitFor(() => s.manager.runningId() === null);

    const hash = (await s.manager.checksPreview(id)).scripts[0]!.checkHash!;
    await s.manager.startCheck(id, { script: "test", checkHash: hash });
    await waitFor(async () => (await s.store.get(id))!.events.at(-1)?.type === "session_end");
    expect(s.manager.runningId()).toBe(id); // 자리 유지
    expect((await s.store.get(id))!.events.at(-2)).toMatchObject({ type: "checks_end", outcome: "passed", cleanupOk: false });
    expect((await s.manager.checksPreview(id)).blocked).toMatch(/중지를 눌러/);
    await expect(s.manager.startCheck(id, { script: "test", checkHash: hash })).rejects.toBeInstanceOf(BusyError);

    h.reaps.push(false, true);
    s.manager.stop(id); // 1회째 실패: 그대로
    await new Promise((r) => setTimeout(r, 50));
    expect(s.manager.runningId()).toBe(id);
    s.manager.stop(id);
    await waitFor(() => s.manager.runningId() === null);
    const p = await s.manager.checksPreview(id);
    expect(p.blocked).toBeUndefined();
    expect(p.untested).toBe(true); // 정리 실패한 통과는 면제 근거가 아니다
  });

  // Codex 적대적 리뷰 회귀 (PR #21): 결과 저장이 계속 실패해도 화면이 실행 중에 갇히지 않는다
  it("결과 저장 실패: 메모리에서 unavailable + session_end로 닫고, 다시 실행할 수 있다", async () => {
    h.cleanupOk = true;
    const claude = new FakeAgent("claude", (input): AgentEvent[] => {
      if (input.prompt.startsWith(PLAN_PROMPT_PREFIX)) return [{ type: "final", text: PLAN }];
      if (input.execution?.role === "implementer") writeFileSync(join(input.cwd, "lib", "b.ts"), "3\n");
      return [{ type: "final", text: "ok" }];
    });
    const codex = new FakeAgent("codex", (input): AgentEvent[] => [{ type: "final", text: input.prompt.startsWith(PLAN_PROMPT_PREFIX) ? PLAN : "- 없음" }]);
    const s = makeManager({ claude, codex }, mkdtempSync(join(tmpdir(), "lost-")), { execRoot: env.root });
    const { id } = await s.manager.startExecution({ requirement: "b", projectDir: env.src, implementer: "claude", reviewer: "codex" });
    await waitFor(() => s.manager.runningId() === null);
    const ready = (await s.store.get(id))!.events.find((e) => e.type === "plan_ready") as Extract<StoredEvent, { type: "plan_ready" }>;
    await s.manager.approve(id, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    await waitFor(() => s.manager.runningId() === null);

    const hash = (await s.manager.checksPreview(id)).scripts[0]!.checkHash!;
    const finish = vi.spyOn(s.store, "finish").mockRejectedValue(new Error("disk full"));
    await s.manager.startCheck(id, { script: "test", checkHash: hash });
    await waitFor(() => s.manager.runningId() === null);
    expect(finish).toHaveBeenCalledTimes(2); // 한 번 재시도
    const seen: StoredEvent[] = [];
    await s.manager.subscribe(id, (e) => seen.push(e)); // 재접속 리플레이
    expect(seen.at(-1)).toMatchObject({ type: "session_end", status: "done" });
    expect(seen.at(-2)).toMatchObject({ type: "checks_end", outcome: "unavailable" });
    const p = await s.manager.checksPreview(id);
    expect(p.untested).toBe(true); // 저장 못 한 결과는 면제 근거가 아니다
    finish.mockRestore();
    await s.manager.startCheck(id, { script: "test", checkHash: hash }); // 자리가 풀려 다시 실행
    await waitFor(() => s.manager.runningId() === null);
    expect((await s.store.get(id))!.events.at(-2)).toMatchObject({ type: "checks_end", outcome: "passed" });
  });
});
