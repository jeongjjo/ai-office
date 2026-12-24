import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent } from "../../server/agents/fake.ts";
import { ApplyInputError, ApplyPendingError, ChecksDepsError, ChecksUnavailableError, ExecStateError } from "../../server/sessionManager.ts";
import { StaleApprovalError } from "../../server/execution/approval.ts";
import { helperAvailable } from "../../server/execution/check/helper.ts";
import { PLAN_PROMPT_PREFIX } from "../../server/execution/prompts.ts";
import type { AgentEvent, AgentRunInput, StoredEvent } from "../../server/types.ts";
import { makeManager, waitFor } from "../server/helpers.ts";
import { makeEnv } from "./helpers.ts";
import { shortTmpOk } from "./check/fixture.ts";

const PLAN = "## 목표\nb.ts 수정\n\n## 변경할 파일\n- `lib/b.ts`\n\n## 구현 단계\n1. 수정\n\n## 검증 방법\n- 확인\n";
const sandboxOk = process.platform === "darwin" && helperAvailable() && shortTmpOk;

let env: ReturnType<typeof makeEnv>;
beforeEach(() => {
  env = makeEnv();
  // zero-dep npm 프로젝트: lockfile v3, node_modules 없음 (makeEnv의 node_modules는 목록 밖 패키지라 지운다)
  rmSync(join(env.src, "node_modules"), { recursive: true, force: true });
});
afterEach(() => env.cleanup());

function project(scripts: Record<string, string>) {
  const pkg = { name: "p", version: "1.0.0", scripts };
  writeFileSync(join(env.src, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(env.src, "package-lock.json"), JSON.stringify({ name: "p", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "p", version: "1.0.0" } } }));
}

function setup(impl: (input: AgentRunInput) => void = (input) => writeFileSync(join(input.cwd, "lib", "b.ts"), "export const b = 3;\n")) {
  const claude = new FakeAgent("claude", (input): AgentEvent[] => {
    if (input.prompt.startsWith(PLAN_PROMPT_PREFIX)) return [{ type: "final", text: PLAN }];
    if (input.execution?.role === "implementer") impl(input);
    return [{ type: "final", text: "구현함" }];
  });
  const codex = new FakeAgent("codex", (input): AgentEvent[] => [{ type: "final", text: input.prompt.startsWith(PLAN_PROMPT_PREFIX) ? PLAN : "- 없음" }]);
  return makeManager({ claude, codex }, mkdtempSync(join(tmpdir(), "chk-flow-")), { execRoot: env.root });
}

async function done(s: ReturnType<typeof setup>) {
  const { id } = await s.manager.startExecution({ requirement: "b를 3으로", projectDir: env.src, implementer: "claude", reviewer: "codex" });
  await waitFor(() => s.manager.runningId() === null);
  const ready = (await s.store.get(id))!.events.find((e) => e.type === "plan_ready") as Extract<StoredEvent, { type: "plan_ready" }>;
  await s.manager.approve(id, { planHash: ready.planHash, baselineHash: ready.baselineHash });
  await waitFor(() => s.manager.runningId() === null);
  return id;
}
const ends = async (s: ReturnType<typeof setup>, id: string) => (await s.store.get(id))!.events.filter((e) => e.type === "checks_end");

describe("테스트 실행 상태 (P3 PR2b)", () => {
  it("미리보기: 스크립트·훅·checkHash, 미테스트, 해시가 다르면 시작 거부", async () => {
    project({ typecheck: "node -e 0", test: "node -e 0", pretest: "node -e 1" });
    const s = setup();
    const id = await done(s);
    const p = await s.manager.checksPreview(id);
    expect(p.scripts.map((x) => [x.script, x.pre, !!x.checkHash])).toEqual([["typecheck", undefined, true], ["test", "node -e 1", true]]);
    expect(p.deps).toEqual({ ok: true });
    expect(p.untested).toBe(true);
    expect((await s.manager.applyPreview(id)).untested).toBe(true);
    await expect(s.manager.startCheck(id, { script: "test", checkHash: "x" })).rejects.toBeInstanceOf(process.platform === "darwin" ? StaleApprovalError : ChecksUnavailableError);
    expect(s.manager.runningId()).toBeNull();
  });

  it("의존성 차단은 사유와 함께 거부", async () => {
    project({ test: "node -e 0" });
    const s = setup();
    const id = await done(s);
    mkdirSync(join(env.src, "node_modules", "y"), { recursive: true }); // 목록 밖 패키지
    const p = await s.manager.checksPreview(id);
    expect(p.deps).toEqual({ ok: false, reasons: ["목록 밖 패키지: node_modules/y"] });
    expect(p.scripts[0]!.checkHash).toBeUndefined();
    if (process.platform === "darwin") await expect(s.manager.startCheck(id, { script: "test", checkHash: "x" })).rejects.toBeInstanceOf(ChecksDepsError);
  });

  it("기준 변경: 스크립트가 부르는 파일을 바꾸면 통과해도 면제 아님", async () => {
    project({ test: "node t.js" });
    writeFileSync(join(env.src, "t.js"), "0\n");
    const s = setup((input) => { writeFileSync(join(input.cwd, "t.js"), "1\n"); writeFileSync(join(input.cwd, "x.test.ts"), "1\n"); });
    const id = await done(s);
    const p = await s.manager.checksPreview(id);
    expect(p.baselineChanged).toEqual(["t.js"]);
    expect(p.added).toEqual(["x.test.ts"]);
  });

  it.runIf(process.platform === "darwin")("적용한 세션은 테스트 거부, 되돌리면 다시 허용", async () => {
    project({ test: "node -e 0" });
    const s = setup();
    const id = await done(s);
    const changesHash = (await s.manager.applyPreview(id)).changesHash;
    await s.manager.apply(id, { changesHash, confirmUntested: true, confirmOutOfPlan: true });
    expect((await s.manager.checksPreview(id)).blocked).toMatch(/적용한 세션/);
    await expect(s.manager.startCheck(id, { script: "test", checkHash: "x" })).rejects.toBeInstanceOf(ExecStateError);
    await s.manager.revert(id);
    expect((await s.manager.checksPreview(id)).blocked).toBeUndefined();
  });

  it("재시작 정리: 끝나지 않은 실행은 interrupted, 정리 실패면 전역 차단·삭제 거부", async () => {
    project({ test: "node -e 0" });
    const s = setup();
    const id = await done(s);
    const p = await s.manager.checksPreview(id);
    await s.store.append(id, { type: "checks_start", runId: "r1", candidate: "a", changesHash: "h", checkHash: p.scripts[0]!.checkHash!, script: "test" });
    mkdirSync(join(env.root, "checks", id, "r1"), { recursive: true }); // 소유 표시 없음 = 정리 실패
    const r = await s.manager.recoverChecks();
    expect(r.interrupted).toBe(1);
    expect(r.results).toEqual([{ id, runId: "r1", cleaned: false, reason: "소유 표시 없음" }]);
    const rec = (await s.store.get(id))!;
    expect(rec.events.at(-2)).toMatchObject({ type: "checks_end", runId: "r1", outcome: "interrupted", cleanupOk: false });
    expect(rec.events.at(-1)).toMatchObject({ type: "session_end", status: "done" });
    expect((await s.manager.checksPreview(id)).blocked).toMatch(/재시작 정리 실패/);
    if (process.platform === "darwin") await expect(s.manager.startCheck(id, { script: "test", checkHash: p.scripts[0]!.checkHash! })).rejects.toBeInstanceOf(ChecksUnavailableError);
    await expect(s.manager.delete(id)).rejects.toBeInstanceOf(ApplyPendingError);
    expect((await s.manager.recoverChecks()).interrupted).toBe(0); // 다시 돌려도 중복으로 닫지 않는다
  });
});

describe.runIf(sandboxOk)("테스트 실행 (sandbox)", () => {
  async function runScript(s: ReturnType<typeof setup>, id: string, script: "typecheck" | "test") {
    const hash = (await s.manager.checksPreview(id)).scripts.find((x) => x.script === script)!.checkHash!;
    const { runId } = await s.manager.startCheck(id, { script, checkHash: hash });
    await waitFor(() => s.manager.runningId() === null, 60_000);
    return runId;
  }

  it("모두 통과하면 미테스트 확인 없이 적용, 사본은 지운다", async () => {
    project({ typecheck: "node -e 0", test: "node -e \"console.log('ok')\"" });
    const s = setup();
    const id = await done(s);
    const runId = await runScript(s, id, "typecheck");
    expect((await s.manager.applyPreview(id)).untested).toBe(true); // test가 아직
    await runScript(s, id, "test");
    expect((await ends(s, id)).map((e) => [e.type === "checks_end" && e.outcome, e.type === "checks_end" && e.cleanupOk])).toEqual([["passed", true], ["passed", true]]);
    expect(existsSync(join(env.root, "checks", id)) ? readdirSync(join(env.root, "checks", id)) : []).toEqual([]);
    const preview = await s.manager.applyPreview(id);
    expect(preview.untested).toBe(false);
    expect(await s.manager.apply(id, { changesHash: preview.changesHash, confirmOutOfPlan: true })).toMatchObject({ applied: 1 });
    expect(runId).toMatch(/^[A-Za-z0-9_-]+$/);
  }, 120_000);

  it("최신 결과가 실패면 적용 때 별도 확인", async () => {
    project({ test: "node -e \"process.exit(3)\"" });
    const s = setup();
    const id = await done(s);
    await runScript(s, id, "test");
    expect(await ends(s, id)).toMatchObject([{ outcome: "failed", exitCode: 3 }]);
    const preview = await s.manager.applyPreview(id);
    expect(preview.failedChecks).toEqual(["test"]);
    await expect(s.manager.apply(id, { changesHash: preview.changesHash, confirmUntested: true, confirmOutOfPlan: true })).rejects.toBeInstanceOf(ApplyInputError);
    await s.manager.apply(id, { changesHash: preview.changesHash, confirmUntested: true, confirmOutOfPlan: true, confirmFailedChecks: true });
  }, 120_000);

  it("중지하면 stopped, 자리를 놓는다", async () => {
    project({ test: "node -e \"setInterval(()=>{},1000)\"" });
    const s = setup();
    const id = await done(s);
    const hash = (await s.manager.checksPreview(id)).scripts[0]!.checkHash!;
    await s.manager.startCheck(id, { script: "test", checkHash: hash });
    expect(s.manager.runningId()).toBe(id);
    await new Promise((r) => setTimeout(r, 500));
    expect(s.manager.stop(id)).toBe(true);
    await waitFor(() => s.manager.runningId() === null, 60_000);
    expect(await ends(s, id)).toMatchObject([{ outcome: "stopped", cleanupOk: true }]);
  }, 120_000);
});
