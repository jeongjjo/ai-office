import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 승인과 사본 생성 사이의 원본 변경을 재현한다: prepareWorkspace 직전에 beforePrepare 실행
const hook = vi.hoisted(() => ({ beforePrepare: undefined as undefined | (() => void) }));
vi.mock("../../server/execution/workspace.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../server/execution/workspace.ts")>();
  return {
    ...orig,
    prepareWorkspace: ((...a: Parameters<typeof orig.prepareWorkspace>) => {
      hook.beforePrepare?.();
      return orig.prepareWorkspace(...a);
    }) as typeof orig.prepareWorkspace,
  };
});

const { FakeAgent } = await import("../../server/agents/fake.ts");
const { ExecStateError, BusyError } = await import("../../server/sessionManager.ts");
const { StaleApprovalError } = await import("../../server/execution/approval.ts");
const { scanSource, WORKSPACE_MARKER } = await import("../../server/execution/manifest.ts");
const { executionPaths } = await import("../../server/execution/storage.ts");
const { WorkspaceOwnershipError } = await import("../../server/execution/workspace.ts");
const { changesView } = await import("../../server/execution/flow.ts");
const { PLAN_PROMPT_PREFIX } = await import("../../server/execution/prompts.ts");
const { SessionStore } = await import("../../server/store/sessionStore.ts");
const { makeManager, makeManagerAt, waitFor } = await import("../server/helpers.ts");
const { makeEnv } = await import("./helpers.ts");
import type { AgentEvent, AgentRunInput, StoredEvent } from "../../server/types.ts";

const PLAN = "## 목표\nb.ts 수정\n\n## 변경할 파일\n- `lib/b.ts`\n\n## 구현 단계\n1. 수정\n\n## 검증 방법\n- 확인\n";

type Impl = (input: AgentRunInput) => AgentEvent[] | "hang";
const okImpl: Impl = (input) => {
  writeFileSync(join(input.cwd, "lib", "b.ts"), "export const b = 3;\n");
  writeFileSync(join(input.cwd, "extra.ts"), "x\n"); // 계획 밖
  return [{ type: "final", text: "구현함" }];
};

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => {
  hook.beforePrepare = undefined;
  env.cleanup();
});

function setup(opts: { impl?: Impl; review?: (input: AgentRunInput) => AgentEvent[] | "hang"; root?: string } = {}) {
  const claude = new FakeAgent("claude", (input) => {
    if (input.prompt.startsWith(PLAN_PROMPT_PREFIX)) return [{ type: "final", text: PLAN }];
    if (input.execution?.role === "implementer") return (opts.impl ?? okImpl)(input);
    return [{ type: "final", text: "?" }];
  });
  const codex = new FakeAgent("codex", (input) =>
    input.prompt.startsWith(PLAN_PROMPT_PREFIX) ? [{ type: "final", text: PLAN }] : (opts.review ?? (() => [{ type: "final", text: "- 없음" }]))(input),
  );
  const m = makeManager({ claude, codex }, opts.root ?? mkdtempSync(join(tmpdir(), "flow-")), { execRoot: env.root });
  const implCalls = () => [claude, codex].flatMap((a) => a.calls).filter((c) => c.execution?.role === "implementer").length;
  return { ...m, claude, codex, implCalls };
}

const req = (over: Record<string, unknown> = {}) => ({ requirement: "b를 3으로", projectDir: env.src, implementer: "claude", reviewer: "codex", ...over });

async function planned(s: ReturnType<typeof setup>, over: Record<string, unknown> = {}) {
  const { id } = await s.manager.startExecution(req(over));
  await waitFor(() => s.manager.runningId() === null);
  const rec = (await s.store.get(id))!;
  const ready = rec.events.find((e) => e.type === "plan_ready") as Extract<StoredEvent, { type: "plan_ready" }>;
  return { id, rec, ready, hashes: ready && { planHash: ready.planHash, baselineHash: ready.baselineHash } };
}

const idle = (s: { manager: { runningId(): string | null } }) => waitFor(() => s.manager.runningId() === null);
const types = async (s: ReturnType<typeof setup>, id: string) => (await s.store.get(id))!.events.map((e) => e.type);
const ev = async <T extends StoredEvent["type"]>(s: ReturnType<typeof setup>, id: string, t: T) =>
  (await s.store.get(id))!.events.filter((e): e is Extract<StoredEvent, { type: T }> => e.type === t);

describe("실행 흐름 (FakeAgent)", () => {
  it("정상 흐름: 계획 → awaiting_approval → 승인 → done, 변경·리뷰 기록, 원본(제외 파일 포함) 그대로", async () => {
    const s = setup();
    const before = scanSource(env.src).baselineHash;
    const { id, rec, ready, hashes } = await planned(s);
    expect(rec.meta).toMatchObject({ status: "awaiting_approval", mode: "execute", execution: { projectDir: env.src, root: env.root } });
    expect(ready).toMatchObject({ missingSections: ["위험"], expectedFiles: ["lib/b.ts"] });
    expect(ready.excluded.map((x) => x.path)).toContain(".env");
    expect(rec.events.at(-1)).toMatchObject({ type: "session_end", status: "awaiting_approval" });
    // 계획 작성자는 읽기 전용(토론 모드 + 참고 폴더 = 원본), 요구사항은 stdin 프롬프트에만
    const planCall = s.claude.calls[0]!;
    expect(planCall).toMatchObject({ mode: "discuss", referenceDir: env.src });
    expect(planCall.writable).toBeUndefined();
    expect(planCall.systemPrompt).not.toContain("b를 3으로");
    expect(existsSync(join(executionPaths(env.root, id).run, "plan.md"))).toBe(true);

    await s.manager.approve(id, hashes);
    await idle(s);
    const end = (await s.store.get(id))!;
    expect(end.meta.status).toBe("done");
    expect(s.implCalls()).toBe(1);
    const [changes] = await ev(s, id, "changes_ready");
    expect(changes).toMatchObject({ added: 1, modified: 1, deleted: 0, outOfPlan: ["extra.ts"] });
    expect(changes!.partial).toBeUndefined();
    const [review] = await ev(s, id, "review_end");
    expect(review).toMatchObject({ ok: true, changesHash: changes!.changesHash });
    expect(scanSource(env.src).baselineHash).toBe(before);
    const view = changesView(end.meta, end.events)!;
    expect(view).toMatchObject({ tampered: false, discarded: false, review: { status: "ok", findings: [] } });
    expect(view.files.find((f) => f.path === "lib/b.ts")!.diff).toContain("+export const b = 3;");
    // 구현자 입력은 정책 함수가 만든다: 사본 cwd, 쓰기, resume 없음
    const implCall = s.claude.calls.find((c) => c.execution?.role === "implementer")!;
    expect(implCall).toMatchObject({ mode: "execute", writable: true, cwd: executionPaths(env.root, id).workspace("a") });
    expect(implCall.resumeId).toBeUndefined();
  });

  it("거부: stopped + discarded, 구현자 0회. 다시 승인 불가", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    await s.manager.reject(id);
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("stopped");
    expect(rec.events.at(-2)).toMatchObject({ type: "phase", phase: "discarded" });
    await expect(s.manager.approve(id, hashes)).rejects.toBeInstanceOf(ExecStateError);
    expect(s.implCalls()).toBe(0);
  });

  it("낡은 승인 409: planHash 틀림, 계획 뒤 제외 파일(.env) 변경 → 바뀐 경로, 상태 유지", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    await expect(s.manager.approve(id, { ...hashes, planHash: "x" })).rejects.toBeInstanceOf(StaleApprovalError);
    writeFileSync(join(env.src, ".env"), "SECRET=2\n");
    const err = await s.manager.approve(id, hashes).catch((e) => e);
    expect(err).toBeInstanceOf(StaleApprovalError);
    expect(err.paths).toEqual([".env"]);
    expect((await s.store.get(id))!.meta.status).toBe("awaiting_approval");
    expect(s.manager.runningId()).toBeNull();
    expect(s.implCalls()).toBe(0);
  });

  it("승인과 사본 생성 사이 원본 변경 → failed, 구현자 0회, 원본 쓰기 없음", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    hook.beforePrepare = () => writeFileSync(join(env.src, ".env"), "SECRET=9\n");
    await s.manager.approve(id, hashes);
    await idle(s);
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("failed");
    expect(rec.events.some((e) => e.type === "error" && /원본이 바뀌었다/.test(e.message))).toBe(true);
    expect(s.implCalls()).toBe(0);
    expect(existsSync(executionPaths(env.root, id).workspace("a"))).toBe(false);
  });

  it("동시 승인 두 건: 하나만 통과, 구현자 1회", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    const r = await Promise.allSettled([s.manager.approve(id, hashes), s.manager.approve(id, hashes)]);
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(BusyError);
    await idle(s);
    expect(s.implCalls()).toBe(1);
    expect((await ev(s, id, "approved")).length).toBe(1);
  });

  it("승인·거부·삭제 경쟁: 정확히 하나만 성공", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    const r = await Promise.allSettled([s.manager.approve(id, hashes), s.manager.reject(id), s.manager.delete(id)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r[0]!.status).toBe("fulfilled"); // 처음 자리를 잡은 요청
    await idle(s);
  });

  it("승인 저장 실패 → 구현자 0회, awaiting_approval 복원, 다시 승인 가능", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    const spy = vi.spyOn(s.store, "append").mockRejectedValueOnce(new Error("디스크 가득"));
    await expect(s.manager.approve(id, hashes)).rejects.toThrow("디스크 가득");
    spy.mockRestore();
    expect((await s.store.get(id))!.meta.status).toBe("awaiting_approval");
    expect(s.manager.runningId()).toBeNull();
    expect(s.implCalls()).toBe(0);
    await s.manager.approve(id, hashes);
    await idle(s);
    expect(s.implCalls()).toBe(1);
  });

  it("재시작: 승인 대기는 유지되고 새 매니저로 승인, 구현 중이면 interrupted", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-"));
    const s = setup({ root, impl: () => "hang" });
    const { id, hashes } = await planned(s);
    const store2 = new SessionStore(join(root, "data"));
    expect(await store2.markInterrupted()).toBe(0);
    expect((await store2.get(id))!.meta.status).toBe("awaiting_approval");
    // 새 매니저(같은 저장소)로 승인: 구현자가 멈춰 있는 동안 재시작을 흉내낸다
    const s2 = setup({ root, impl: () => "hang" });
    await s2.manager.approve(id, hashes);
    // 구현자 발언 시작이 디스크에 저장된 뒤 (두 저장소가 같은 파일을 동시에 쓰지 않게)
    await waitFor(async () => (await s2.store.get(id))!.events.some((e) => e.type === "turn_start" && e.round === 2));
    const store3 = new SessionStore(join(root, "data"));
    expect(await store3.markInterrupted()).toBe(1);
    expect((await store3.get(id))!.meta.status).toBe("interrupted");
    s2.manager.stop(id);
    await idle(s2);
  });

  it("구현 실패 → failed + 부분 diff + 사본 보존", async () => {
    const s = setup({
      impl: (input) => {
        writeFileSync(join(input.cwd, "half.ts"), "h\n");
        return [{ type: "error", message: "CLI 죽음" }];
      },
    });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("failed");
    expect((await ev(s, id, "changes_ready"))[0]).toMatchObject({ partial: true, added: 1 });
    expect(existsSync(join(executionPaths(env.root, id).workspace("a"), "half.ts"))).toBe(true);
    expect(rec.events.some((e) => e.type === "review_end")).toBe(false);
    expect(changesView(rec.meta, rec.events)!.review.status).toBe("none");
  });

  it("검토 실패 → done + 리뷰 없음, 형식 밖 리뷰 → 구조화 실패", async () => {
    const s = setup({ review: () => [{ type: "error", message: "codex 죽음" }] });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    let rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect((await ev(s, id, "review_end"))[0]).toMatchObject({ ok: false });
    expect(changesView(rec.meta, rec.events)!.review.status).toBe("none");

    const s2 = setup({ review: () => [{ type: "final", text: "대체로 괜찮아 보입니다" }] });
    const p2 = await planned(s2);
    await s2.manager.approve(p2.id, p2.hashes);
    await idle(s2);
    rec = (await s2.store.get(p2.id))!;
    expect(changesView(rec.meta, rec.events)!.review).toMatchObject({ status: "unstructured", text: "대체로 괜찮아 보입니다" });
  });

  it("구현 중 중지 → stopped + 부분 diff. 실행 세션엔 결론·지시·다음 라운드가 안 먹는다", async () => {
    const s = setup({
      impl: (input) => {
        writeFileSync(join(input.cwd, "half.ts"), "h\n");
        return "hang";
      },
    });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await waitFor(() => s.implCalls() === 1);
    expect(s.manager.conclude(id)).toBe(false);
    expect(s.manager.addDirective(id, "x")).toBeNull();
    expect(s.manager.nextRound(id, 1)).toBe(false);
    s.manager.stop(id);
    await idle(s);
    expect((await s.store.get(id))!.meta.status).toBe("stopped");
    expect((await ev(s, id, "changes_ready"))[0]).toMatchObject({ partial: true, added: 1 });
  });

  it("리뷰 뒤 사본 변조 → tampered + 리뷰 무효", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    writeFileSync(join(executionPaths(env.root, id).workspace("a"), "lib", "b.ts"), "export const b = 4;\n");
    const rec = (await s.store.get(id))!;
    const view = changesView(rec.meta, rec.events)!;
    expect(view.tampered).toBe(true);
    expect(view.review.status).toBe("invalid");
  });

  it("토론용 continue·retry 거부", async () => {
    const s = setup({ impl: () => [{ type: "error", message: "x" }] });
    const { id, hashes } = await planned(s);
    await expect(s.manager.continue(id, { question: "q", rounds: 1 })).rejects.toBeInstanceOf(ExecStateError);
    await s.manager.approve(id, hashes);
    await idle(s);
    expect((await s.store.get(id))!.meta.status).toBe("failed");
    await expect(s.manager.retry(id, "resume")).rejects.toBeInstanceOf(ExecStateError);
    expect(s.manager.runningId()).toBeNull();
  });

  it("폐기는 사본만 지우고 plan·patch 보존, 두 번째 폐기 409. 삭제는 runs까지", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    await expect(s.manager.discard(id)).rejects.toBeInstanceOf(ExecStateError); // 승인 대기면 거부를 써야 함
    await s.manager.approve(id, hashes);
    await idle(s);
    const p = executionPaths(env.root, id);
    await s.manager.discard(id);
    expect(existsSync(p.workspace("a"))).toBe(false);
    expect(readFileSync(join(p.run, "plan.md"), "utf8")).toBe(PLAN);
    expect(existsSync(join(p.candidate("a"), "changes.patch"))).toBe(true);
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect(rec.events.at(-1)).toMatchObject({ type: "session_end", status: "done" });
    expect(changesView(rec.meta, rec.events)!.discarded).toBe(true);
    await expect(s.manager.discard(id)).rejects.toBeInstanceOf(ExecStateError);
    await s.manager.delete(id);
    expect(existsSync(p.run)).toBe(false);
    expect(await s.store.get(id)).toBeNull();
  });

  it("소유 표시가 다르면 폐기·세션 삭제 모두 실패(사본·기록 보존, 경로 안내), 사용자가 치우면 다시 삭제된다", async () => {
    const { rmSync } = await import("node:fs");
    const s = setup();
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const p = executionPaths(env.root, id);
    const ws = p.workspace("a");
    writeFileSync(join(ws, WORKSPACE_MARKER), JSON.stringify({ id: "someone-else", candidate: "a" }));
    await expect(s.manager.discard(id)).rejects.toBeInstanceOf(WorkspaceOwnershipError);
    expect(existsSync(ws)).toBe(true);
    const err = await s.manager.delete(id).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceOwnershipError);
    expect(err.message).toContain(ws);
    expect(existsSync(ws)).toBe(true);
    expect(existsSync(p.run)).toBe(true); // 실행 기록도 남긴다
    expect((await s.store.get(id))!.meta.deletePending).toBe(true); // 다시 삭제만 허용
    rmSync(ws, { recursive: true, force: true }); // 사용자가 확인하고 치움
    await s.manager.delete(id);
    expect(await s.store.get(id)).toBeNull();
    expect(existsSync(p.run)).toBe(false);
  });

  it("정책 거부: Codex 구현자 → failed, 구현자 CLI 0회", async () => {
    const s = setup();
    const { id, hashes } = await planned(s, { implementer: "codex", reviewer: "claude" });
    await s.manager.approve(id, hashes);
    await idle(s);
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("failed");
    expect(rec.events.some((e) => e.type === "error" && /구현자로 쓸 수 없는 어댑터/.test(e.message))).toBe(true);
    expect(s.codex.calls.filter((c) => c.mode === "execute")).toHaveLength(0);
  });

  it("저장 루트가 원본과 겹치거나 세션 기록 폴더가 원본 안이면 시작 거부", async () => {
    const s = setup();
    await expect(s.manager.startExecution(req({ projectDir: env.base }))).rejects.toThrow(/겹친다/);
    const inside = makeManagerAt(join(env.src, "comm-like"));
    await expect(inside.manager.startExecution(req())).rejects.toThrow(/세션 기록 폴더/);
    expect(s.manager.runningId()).toBeNull();
  });

  it("계획 중 원본이 바뀌면 failed", async () => {
    const claude = new FakeAgent("claude", () => {
      writeFileSync(join(env.src, "a.ts"), "changed\n");
      return [{ type: "final", text: PLAN }];
    });
    const m = makeManager({ claude, codex: claude }, mkdtempSync(join(tmpdir(), "flow-")), { execRoot: env.root });
    const { id } = await m.manager.startExecution(req());
    await idle(m);
    const rec = (await m.store.get(id))!;
    expect(rec.meta.status).toBe("failed");
    expect(rec.events.some((e) => e.type === "plan_ready")).toBe(false);
  });
});

describe("적대적 리뷰 회귀", () => {
  it("계획 뒤 원본이 바뀌면 바뀐 원본의 최신 해시를 보내도 409", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    writeFileSync(join(env.src, ".env"), "SECRET=7\n");
    const fresh = scanSource(env.src).baselineHash;
    await expect(s.manager.approve(id, { ...hashes, baselineHash: fresh })).rejects.toBeInstanceOf(StaleApprovalError);
    expect(s.implCalls()).toBe(0);
  });

  it("거부 기록만 남고 종료 저장 전에 죽은 세션(디스크: awaiting_approval + discarded)은 승인 불가", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    await s.store.append(id, { type: "phase", phase: "discarded" }); // 옛 비원자 거부의 중단 흔적
    await expect(s.manager.approve(id, hashes)).rejects.toBeInstanceOf(ExecStateError);
    expect(s.implCalls()).toBe(0);
  });

  it("거부·폐기는 discarded와 session_end를 한 번에 저장한다", async () => {
    const s = setup();
    const { id } = await planned(s);
    const spy = vi.spyOn(s.store, "append");
    await s.manager.reject(id);
    expect(spy.mock.calls.some(([, e]) => e.type === "phase")).toBe(false);
    const last2 = (await s.store.get(id))!.events.slice(-2);
    expect(last2).toMatchObject([{ type: "phase", phase: "discarded" }, { type: "session_end", status: "stopped" }]);
    spy.mockRestore();
  });

  it("diff가 검토 상한을 넘으면 전체 변경 목록을 주고 리뷰는 부분 리뷰(지적 없음으로 표시 안 함)", async () => {
    const s = setup({
      impl: (input) => {
        writeFileSync(join(input.cwd, "big.ts"), "x".repeat(80).concat("\n").repeat(1000));
        return [{ type: "final", text: "구현함" }];
      },
    });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const reviewCall = s.codex.calls.find((c) => c.execution?.role === "reviewer")!;
    expect(reviewCall.prompt).toContain("A big.ts");
    const rec = (await s.store.get(id))!;
    expect((await ev(s, id, "review_end"))[0]).toMatchObject({ ok: true, partial: true });
    expect(changesView(rec.meta, rec.events)!.review.status).toBe("partial");
  });
});

describe("적대적 리뷰 회귀 2", () => {
  it("거부 저장이 실패하면 오류를 돌려주고 디스크는 승인 대기 그대로 (성공으로 응답하지 않음)", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-"));
    const s = setup({ root });
    const { id } = await planned(s);
    const spy = vi.spyOn(s.store, "finish").mockRejectedValue(new Error("디스크 가득"));
    await expect(s.manager.reject(id)).rejects.toThrow("디스크 가득");
    spy.mockRestore();
    expect(s.manager.runningId()).toBeNull();
    expect((await new SessionStore(join(root, "data")).get(id))!.meta.status).toBe("awaiting_approval");
  });

  it("폐기 저장이 실패해도 오류를 돌려준다", async () => {
    const s = setup();
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const spy = vi.spyOn(s.store, "finish").mockRejectedValue(new Error("디스크 가득"));
    await expect(s.manager.discard(id)).rejects.toThrow("디스크 가득");
    spy.mockRestore();
    await s.manager.discard(id); // 다시 시도하면 끝난다 (사본은 이미 없음)
    expect(changesView((await s.store.get(id))!.meta, (await s.store.get(id))!.events)!.discarded).toBe(true);
  });

  it("구현 중 원본에 접근할 수 없게 돼도 고정 결과는 저장하고 경고만", async () => {
    const { renameSync } = await import("node:fs");
    const s = setup({
      impl: (input) => {
        writeFileSync(join(input.cwd, "lib", "b.ts"), "export const b = 3;\n");
        renameSync(env.src, `${env.src}-moved`);
        return [{ type: "final", text: "구현함" }];
      },
    });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const [changes] = await ev(s, id, "changes_ready");
    expect(changes).toMatchObject({ modified: 1 });
    expect(changes!.sourceWarning).toMatch(/원본을 다시 확인하지 못했다/);
    const rec = (await s.store.get(id))!;
    expect(changesView(rec.meta, rec.events)!.files).toHaveLength(1);
  });

  it("파일 단위로 diff가 생략되면(큰 파일 전체 교체) 부분 리뷰", async () => {
    const lines = (p: string) => Array.from({ length: 2100 }, (_, i) => `${p}${i}`).join("\n") + "\n";
    writeFileSync(join(env.src, "big.txt"), lines("a"));
    const s = setup({
      impl: (input) => {
        writeFileSync(join(input.cwd, "big.txt"), lines("b"));
        return [{ type: "final", text: "구현함" }];
      },
    });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    expect(s.codex.calls.find((c) => c.execution?.role === "reviewer")!.prompt).toContain("M big.txt (diff 생략)");
    expect((await ev(s, id, "review_end"))[0]).toMatchObject({ ok: true, partial: true });
    const rec = (await s.store.get(id))!;
    expect(changesView(rec.meta, rec.events)!.review.status).toBe("partial");
  });
});

describe("적대적 리뷰 회귀 5", () => {
  it("토론 결론만으로 시작해도 구현자·검토자 프롬프트에 결론이 들어간다 (세션에 스냅샷)", async () => {
    const s = setup();
    const { id, hashes } = await planned(s, { requirement: "", conclusion: "결론: b는 반드시 3이어야 한다", fromSessionId: "disc1" });
    expect((await s.store.get(id))!.meta.execution).toMatchObject({ requirement: "", conclusion: "결론: b는 반드시 3이어야 한다" });
    await s.manager.approve(id, hashes);
    await idle(s);
    const implPrompt = s.claude.calls.find((c) => c.execution?.role === "implementer")!.prompt;
    const reviewPrompt = s.codex.calls.find((c) => c.execution?.role === "reviewer")!.prompt;
    for (const p of [implPrompt, reviewPrompt]) expect(p).toContain("결론: b는 반드시 3이어야 한다");
  });

  it("다시 계획: 저장된 입력으로 새 세션을 만든 뒤에야 기존 계획을 거부", async () => {
    const s = setup();
    const { id } = await planned(s, { requirement: "", conclusion: "결론 X", fromSessionId: "disc1" });
    const { id: next } = await s.manager.replan(id);
    await idle(s);
    expect(next).not.toBe(id);
    expect((await s.store.get(id))!.meta.status).toBe("stopped");
    const n = (await s.store.get(next))!;
    expect(n.meta.status).toBe("awaiting_approval");
    expect(n.meta.execution).toMatchObject({ projectDir: env.src, conclusion: "결론 X", fromSessionId: "disc1" });
    expect(n.meta.participants.map((p) => p.agentId)).toEqual(["claude", "codex"]);
  });

  it("다시 계획의 새 세션 생성이 실패하면 기존 계획은 승인 대기 그대로", async () => {
    const s = setup();
    const { id } = await planned(s);
    const spy = vi.spyOn(s.store, "create").mockRejectedValueOnce(new Error("디스크 가득"));
    await expect(s.manager.replan(id)).rejects.toThrow("디스크 가득");
    spy.mockRestore();
    expect(s.manager.runningId()).toBeNull();
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("awaiting_approval");
    expect(rec.events.some((e) => e.type === "phase" && e.phase === "discarded")).toBe(false);
  });

  it("구현 전 고정이 실패해도(사본만 있음) 폐기로 사본을 지울 수 있다", async () => {
    const { symlinkSync } = await import("node:fs");
    const s = setup({ impl: (input) => { symlinkSync("/etc/hosts", join(input.cwd, "bad-link")); return [{ type: "final", text: "구현함" }]; } });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const rec = (await s.store.get(id))!;
    expect(rec.events.some((e) => e.type === "workspace_ready")).toBe(true);
    expect(rec.events.some((e) => e.type === "changes_ready")).toBe(false);
    const ws = executionPaths(env.root, id).workspace("a");
    expect(existsSync(ws)).toBe(true);
    await s.manager.discard(id);
    expect(existsSync(ws)).toBe(false);
    expect(existsSync(executionPaths(env.root, id).run)).toBe(true);
  });
});

describe("미룬 minor", () => {
  it("changes.json이 손상되면 원인을 밝힌 RunRecordError", async () => {
    const { RunRecordError } = await import("../../server/execution/flow.ts");
    const s = setup();
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    writeFileSync(join(executionPaths(env.root, id).candidate("a"), "changes.json"), "{깨짐");
    const rec = (await s.store.get(id))!;
    expect(() => changesView(rec.meta, rec.events)).toThrow(RunRecordError);
    expect(() => changesView(rec.meta, rec.events)).toThrow(/changes\.json/);
  });

  it("changes.patch는 git 형식으로 저장되고 patchSkipped가 조회된다. 필드 없는 옛 기록도 읽고, 형식이 틀리면 거부", async () => {
    const { RunRecordError } = await import("../../server/execution/flow.ts");
    const s = setup({ impl: (input) => { writeFileSync(join(input.cwd, "img.bin"), Buffer.from([0, 1])); return okImpl(input); } });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const dir = executionPaths(env.root, id).candidate("a");
    const patch = readFileSync(join(dir, "changes.patch"), "utf8");
    expect(patch.startsWith("diff --git a/extra.ts b/extra.ts\n")).toBe(true);
    expect(patch.endsWith("\n")).toBe(true);
    expect(patch).not.toContain("img.bin");
    const rec = (await s.store.get(id))!;
    expect(changesView(rec.meta, rec.events)!.patchSkipped).toEqual([{ path: "img.bin", reason: expect.stringContaining("바이너리") }]);

    const file = join(dir, "changes.json");
    const { patchSkipped: _, ...old } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(old));
    const view = changesView(rec.meta, rec.events)!;
    expect(view.patchSkipped).toBeUndefined();
    expect(view.files).toHaveLength(3);
    writeFileSync(file, JSON.stringify({ ...old, patchSkipped: [{ path: "x" }] }));
    expect(() => changesView(rec.meta, rec.events)).toThrow(RunRecordError);
  });

  it("integrity.json을 못 읽으면 승인은 RunRecordError, 세션은 승인 대기 그대로", async () => {
    const { RunRecordError } = await import("../../server/execution/flow.ts");
    const s = setup();
    const { id, hashes } = await planned(s);
    writeFileSync(executionPaths(env.root, id).integrity, "{깨짐");
    const err = await s.manager.approve(id, hashes).catch((e) => e);
    expect(err).toBeInstanceOf(RunRecordError);
    expect(err.message).toMatch(/integrity\.json/);
    expect(s.manager.runningId()).toBeNull();
    expect((await s.store.get(id))!.meta.status).toBe("awaiting_approval");
  });

  it("결론만으로 시작한 세션의 구현·검토 프롬프트에 대체 주제 문구가 없다", async () => {
    const s = setup();
    const { id, hashes } = await planned(s, { requirement: "", conclusion: "결론 Y", fromSessionId: "disc1" });
    await s.manager.approve(id, hashes);
    await idle(s);
    const prompts = [...s.claude.calls, ...s.codex.calls].filter((c) => c.execution).map((c) => c.prompt);
    expect(prompts).toHaveLength(2);
    for (const p of prompts) expect(p).not.toContain("토론 결론 기반 구현");
  });

  it("중단·실패로 끝난 실행 세션도 다시 계획할 수 있다 (기존 세션은 그대로)", async () => {
    const s = setup();
    const { id } = await planned(s);
    await s.store.reopen(id);
    await s.store.finish(id, "interrupted"); // 사본 준비 중 서버 종료 흉내
    const { id: next } = await s.manager.replan(id);
    await idle(s);
    const old = (await s.store.get(id))!;
    expect(old.meta.status).toBe("interrupted");
    expect(isDiscardedEv(old.events)).toBe(false);
    const n = (await s.store.get(next))!;
    expect(n.meta.status).toBe("awaiting_approval");
    expect(n.meta.execution).toMatchObject({ projectDir: env.src, requirement: "b를 3으로" });
  });

  it("진행 중(자리 점유)이면 다시 계획은 Busy", async () => {
    const s = setup({ impl: () => "hang" });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await expect(s.manager.replan(id)).rejects.toBeInstanceOf(BusyError);
    s.manager.stop(id);
    await idle(s);
  });
});

const isDiscardedEv = (events: readonly StoredEvent[]) => events.some((e) => e.type === "phase" && e.phase === "discarded");

const { ApplyInputError, ApplyPendingError } = await import("../../server/sessionManager.ts");
const { ApplyConflictError } = await import("../../server/execution/applyCheck.ts");

describe("원본 적용 (P3 PR1)", () => {
  async function done(s: ReturnType<typeof setup>) {
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const preview = await s.manager.applyPreview(id);
    return { id, preview, req: { changesHash: preview.changesHash, confirmUntested: true, confirmOutOfPlan: true } };
  }

  it("계획 밖 변경은 별도 확인, 동시 적용은 하나만, 되돌리면 다시 적용 가능", async () => {
    const s = setup();
    const before = scanSource(env.src).baselineHash;
    const { id, preview, req } = await done(s);
    expect(preview.files).toEqual([{ path: "extra.ts", action: "write", outOfPlan: true }, { path: "lib/b.ts", action: "write", outOfPlan: false }]);
    await expect(s.manager.apply(id, { ...req, confirmOutOfPlan: false })).rejects.toBeInstanceOf(ApplyInputError);
    const both = await Promise.allSettled([s.manager.apply(id, req), s.manager.apply(id, req)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(BusyError);
    expect(readFileSync(join(env.src, "lib", "b.ts"), "utf8")).toBe("export const b = 3;\n");
    expect((await ev(s, id, "apply_end"))).toMatchObject([{ ok: true, applied: 2, skipped: 0 }]);
    await s.manager.revert(id);
    expect(scanSource(env.src).baselineHash).toBe(before);
    await s.manager.apply(id, req);
    expect(changesView((await s.store.get(id))!.meta, (await s.store.get(id))!.events)!.apply!.state).toBe("done");
  });

  it("부분 구현 후보·폐기한 세션은 적용 불가, 폐기 뒤에도 되돌리기는 된다", async () => {
    const failing = setup({ impl: (input) => { writeFileSync(join(input.cwd, "a.ts"), "x\n"); return [{ type: "error", message: "boom" }]; } });
    const { id: partialId, hashes } = await planned(failing);
    await failing.manager.approve(partialId, hashes);
    await idle(failing);
    await expect(failing.manager.applyPreview(partialId)).rejects.toBeInstanceOf(ExecStateError);

    const s = setup();
    const before = scanSource(env.src).baselineHash;
    const { id, req } = await done(s);
    await s.manager.apply(id, req);
    await s.manager.discard(id);
    await expect(s.manager.applyPreview(id)).rejects.toBeInstanceOf(ExecStateError);
    await s.manager.revert(id);
    expect(scanSource(env.src).baselineHash).toBe(before);
  });

  it("고정 이후 사본 변조 → 미리보기 충돌·적용 거부 (쓰기 0회, 기록 없음)", async () => {
    const s = setup();
    const { id, req } = await done(s);
    writeFileSync(join(executionPaths(env.root, id).workspace("a"), "lib", "b.ts"), "evil\n");
    expect((await s.manager.applyPreview(id)).conflicts[0]).toEqual({ path: "", reason: "고정 이후 사본이나 변경 기록이 바뀌었습니다" });
    const before = scanSource(env.src).baselineHash;
    await expect(s.manager.apply(id, req)).rejects.toBeInstanceOf(ApplyConflictError);
    expect(scanSource(env.src).baselineHash).toBe(before);
    expect(await ev(s, id, "apply_end")).toEqual([]);
  });

  it("끝나지 않은 적용 기록이 있으면 세션 삭제 거부, 되돌린 뒤엔 삭제된다 (재시작 뒤 상태 표시 포함)", async () => {
    const s = setup();
    const { id, req } = await done(s);
    const journal = executionPaths(env.root, id).applyJournal;
    // 적용 도중 서버가 죽은 상태: journal started + 첫 파일만 쓰임
    await s.manager.apply(id, req);
    const j = JSON.parse(readFileSync(journal, "utf8"));
    writeFileSync(journal, JSON.stringify({ ...j, state: "started" }));
    writeFileSync(join(env.src, "lib", "b.ts"), "export const b = 2;\n");
    const fresh = makeManager({ claude: s.claude, codex: s.codex }, s.root, { execRoot: env.root });
    const rec = (await fresh.store.get(id))!;
    expect(changesView(rec.meta, rec.events)!.apply).toEqual({ state: "started", candidate: "a", startedAt: expect.any(String), files: [{ path: "extra.ts", now: "applied" }, { path: "lib/b.ts", now: "base" }] });
    await expect(fresh.manager.delete(id)).rejects.toBeInstanceOf(ApplyPendingError);
    await expect(fresh.manager.apply(id, req)).rejects.toBeInstanceOf(ExecStateError);
    expect(await fresh.manager.revert(id)).toEqual({ restored: 1, kept: [], baselineTampered: [] });
    await fresh.manager.delete(id);
    expect(await fresh.store.get(id)).toBeNull();
  });

  it("[리뷰1] changes.json 목록만 바꿔도(해시 유지) 적용은 재스캔 목록을 쓴다: 승인 화면에 없던 삭제가 일어나지 않음", async () => {
    const s = setup();
    const { id, req } = await done(s);
    const file = join(executionPaths(env.root, id).candidate("a"), "changes.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const a = scanSource(env.src).copyEntries.find((e) => e.path === "a.ts")!;
    saved.changes.push({ path: "a.ts", type: "deleted", before: { kind: "file", hash: a.hash, mode: a.mode, size: a.size } });
    saved.files.forEach((f: { outOfPlan: boolean }) => (f.outOfPlan = false)); // 계획 밖 표시도 지움
    writeFileSync(file, JSON.stringify(saved));
    expect((await s.manager.applyPreview(id)).files.map((f) => [f.path, f.outOfPlan])).toEqual([["extra.ts", true], ["lib/b.ts", false]]);
    await expect(s.manager.apply(id, { ...req, confirmOutOfPlan: false })).rejects.toBeInstanceOf(ApplyInputError); // 계획 밖은 계획 원문으로 다시 계산
    expect(await s.manager.apply(id, req)).toEqual({ applied: 2, skipped: 0 });
    expect(existsSync(join(env.src, "a.ts"))).toBe(true);
  });

  it("[리뷰1] 사본과 changes.json 해시를 함께 바꿔도 changes_ready 해시와 다르면 거부", async () => {
    const { rescanChangesHash } = await import("../../server/execution/changes.ts");
    const s = setup();
    const { id, req } = await done(s);
    const paths = executionPaths(env.root, id);
    writeFileSync(join(paths.workspace("a"), "a.ts"), "evil\n");
    const file = join(paths.candidate("a"), "changes.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.changesHash = rescanChangesHash(paths.baseline, paths.workspace("a"));
    writeFileSync(file, JSON.stringify(saved));
    const before = scanSource(env.src).baselineHash;
    await expect(s.manager.apply(id, { ...req, changesHash: saved.changesHash })).rejects.toBeInstanceOf(StaleApprovalError);
    await expect(s.manager.apply(id, req)).rejects.toBeInstanceOf(ApplyConflictError);
    expect(scanSource(env.src).baselineHash).toBe(before);
  });
});

describe("후보 선택 (P3 PR3)", () => {
  it("defaultCandidate: 없으면 a, b 고정이면 b, b가 부분이거나 a와 같으면 a", async () => {
    const { defaultCandidate } = await import("../../server/execution/flow.ts");
    const ready = (candidate: string, partial?: true, changesHash = candidate) => ({ type: "changes_ready", candidate, changesHash, added: 0, modified: 1, deleted: 0, outOfPlan: [], ...(partial ? { partial } : {}), seq: 1, ts: "" }) as StoredEvent;
    expect(defaultCandidate([])).toBe("a");
    expect(defaultCandidate([ready("a")])).toBe("a");
    expect(defaultCandidate([ready("a"), ready("b")])).toBe("b");
    expect(defaultCandidate([ready("a"), ready("b", true)])).toBe("a");
    expect(defaultCandidate([ready("a"), ready("b", undefined, "a")])).toBe("a"); // 수정이 아무것도 안 바꿈
  });
});

const { runFix, planOf } = await import("../../server/execution/flow.ts");
const { cfgs } = await import("../server/helpers.ts");
describe("수정 1회 runFix (P3 PR3)", () => {
  const fixImpl = (fix: Impl): Impl => (input) => (input.prompt.startsWith("# 수정 요청") ? fix(input) : okImpl(input));

  async function doneSession(fix: Impl) {
    const s = setup({ impl: fixImpl(fix) });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const rec = (await s.store.get(id))!;
    const p = planOf(rec.events)!;
    const a = rec.events.find((e) => e.type === "changes_ready")! as Extract<StoredEvent, { type: "changes_ready" }>;
    const approvedAt = rec.events.find((e) => e.type === "approved")!.ts;
    const events: import("../../server/types.ts").SessionEvent[] = [];
    const exec = rec.meta.execution!;
    const go = (signal = new AbortController().signal) => runFix({
      id, root: exec.root, projectDir: exec.projectDir, requirement: "b를 3으로", participants: rec.meta.participants, adapters: { claude: s.claude, codex: s.codex }, configs: cfgs,
      timeoutMs: 5000, implementTimeoutMs: 5000, plan: p.plan,
      fix: { root: exec.root, id, source: exec.projectDir, from: "a", to: "b", fromChangesHash: a.changesHash, ready: p.ready, plan: p.plan, approvedAt },
      failures: [{ script: "test", body: "vitest", tail: "AssertionError", policyHint: false }],
    }, { signal, emit: (e) => events.push(e) });
    return { s, id, a, events, go, paths: executionPaths(env.root, id) };
  }

  it("b에서 고치고 재검토: changesHash가 a와 다르고 a는 그대로", async () => {
    const { s, a, events, go, paths } = await doneSession((input) => {
      writeFileSync(join(input.cwd, "lib", "b.ts"), "export const b = 4;\n");
      return [{ type: "final", text: "고침" }];
    });
    const aChanges = readFileSync(join(paths.candidate("a"), "changes.json"), "utf8");
    const aFile = readFileSync(join(paths.workspace("a"), "lib", "b.ts"), "utf8");
    expect(await go()).toEqual({ status: "done" });
    const ready = events.find((e) => e.type === "changes_ready") as Extract<StoredEvent, { type: "changes_ready" }>;
    expect(ready).toMatchObject({ candidate: "b" });
    expect(ready.partial).toBeUndefined();
    expect(ready.changesHash).not.toBe(a.changesHash);
    expect(events.find((e) => e.type === "workspace_ready")).toMatchObject({ candidate: "b" });
    expect(events.find((e) => e.type === "review_end")).toMatchObject({ candidate: "b", ok: true, changesHash: ready.changesHash });
    expect(events.find((e) => e.type === "fix_end")).toEqual({ type: "fix_end", candidate: "b", outcome: "done", changesHash: ready.changesHash });
    expect(events.filter((e) => e.type === "phase").map((e) => e.type === "phase" && e.phase)).toEqual(["fixing", "apply_approval"]);
    expect(events.filter((e) => e.type === "turn_start").map((e) => e.type === "turn_start" && e.round)).toEqual([4, 5]);
    expect(readFileSync(join(paths.candidate("a"), "changes.json"), "utf8")).toBe(aChanges);
    expect(readFileSync(join(paths.workspace("a"), "lib", "b.ts"), "utf8")).toBe(aFile);
    expect(readFileSync(join(paths.workspace("b"), "lib", "b.ts"), "utf8")).toBe("export const b = 4;\n");
    const fixCall = s.claude.calls.findLast((c) => c.execution?.role === "implementer")!;
    expect(fixCall).toMatchObject({ cwd: paths.workspace("b"), writable: true });
    expect(fixCall.prompt).toContain("AssertionError");
  });

  it("구현자 오류: 부분 고정 + fix_end failed, 검토 없음, 반환 done", async () => {
    const { events, go } = await doneSession((input) => {
      writeFileSync(join(input.cwd, "lib", "b.ts"), "export const b = 5;\n");
      return [{ type: "error", message: "망함" }];
    });
    expect(await go()).toEqual({ status: "done" });
    expect(events.find((e) => e.type === "changes_ready")).toMatchObject({ candidate: "b", partial: true });
    expect(events.find((e) => e.type === "fix_end")).toMatchObject({ candidate: "b", outcome: "failed" });
    expect(events.some((e) => e.type === "review_end")).toBe(false);
  });

  it("사본 준비 예외(b 이미 있음): fix_end failed + error, 반환 done", async () => {
    const { events, go, paths } = await doneSession(() => [{ type: "final", text: "x" }]);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(paths.workspace("b"));
    expect(await go()).toEqual({ status: "done" });
    const end = events.find((e) => e.type === "fix_end") as Extract<import("../../server/types.ts").SessionEvent, { type: "fix_end" }>;
    expect(end).toMatchObject({ outcome: "failed" });
    expect(end.error).toBeTruthy();
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("중지: fix_end stopped", async () => {
    const { events, go } = await doneSession(() => "hang");
    const ac = new AbortController();
    const p = go(ac.signal);
    await waitFor(() => events.some((e) => e.type === "turn_start"));
    ac.abort();
    expect(await p).toEqual({ status: "done" });
    expect(events.find((e) => e.type === "fix_end")).toMatchObject({ outcome: "stopped" });
  });
});

describe("수정 1회 API (P3 PR3)", () => {
  const fixImpl = (fix: Impl): Impl => (input) => (input.prompt.startsWith("# 수정 요청") ? fix(input) : okImpl(input));
  const fixed: Impl = (input) => { writeFileSync(join(input.cwd, "lib", "b.ts"), "export const b = 4;\n"); return [{ type: "final", text: "고침" }]; };

  async function failedA(fix: Impl = fixed, over: Record<string, unknown> = {}, log = "AssertionError: 1 !== 2") {
    writeFileSync(join(env.src, "package.json"), JSON.stringify({ name: "p", scripts: { test: "vitest run" } }));
    const s = setup({ impl: fixImpl(fix) });
    const { id, hashes } = await planned(s);
    await s.manager.approve(id, hashes);
    await idle(s);
    const { changesHash } = await s.manager.applyPreview(id, "a");
    const paths = executionPaths(env.root, id);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(paths.candidate("a"), "checks"), { recursive: true });
    writeFileSync(join(paths.candidate("a"), "checks", "r1.log"), log);
    const base = { runId: "r1", candidate: "a", changesHash, checkHash: "c", script: "test" as const };
    await s.store.append(id, { type: "checks_start", ...base });
    await s.store.finish(id, "done", undefined, [{ type: "checks_end", ...base, outcome: "failed", exitCode: 1, durationMs: 1, outputBytes: log.length, truncated: false, baselineChanged: [], cleanupOk: true, ...over } as never]);
    return { s, id, changesHash, paths };
  }
  const fixEnds = (s: ReturnType<typeof setup>, id: string) => ev(s, id, "fix_end");

  it("실패한 a → 수정 → fix_end done, 상태 done, a·b 모두 미리보기. b는 a의 테스트 결과를 보지 않는다", async () => {
    const { s, id, changesHash } = await failedA();
    expect((await s.manager.checksPreview(id, "a")).fix).toEqual({ eligible: true, scripts: ["test"], runIds: ["r1"], policyHint: false });
    await expect(s.manager.startFix(id, { changesHash: "x" })).rejects.toBeInstanceOf(StaleApprovalError);
    expect(await s.manager.startFix(id, { changesHash })).toEqual({ id });
    await idle(s);
    const rec = (await s.store.get(id))!;
    expect(rec.meta.status).toBe("done");
    expect(await ev(s, id, "fix_start")).toMatchObject([{ candidate: "b", from: "a", fromChangesHash: changesHash, scripts: ["test"], runIds: ["r1"], policyHint: false }]);
    expect(await fixEnds(s, id)).toMatchObject([{ outcome: "done" }]);
    const fixCall = s.claude.calls.findLast((c) => c.execution?.role === "implementer")!;
    expect(fixCall.prompt).toContain("AssertionError: 1 !== 2");
    expect(fixCall.prompt).toContain("vitest run");
    expect((await s.manager.applyPreview(id, "a")).changesHash).toBe(changesHash);
    const b = await s.manager.applyPreview(id, "b");
    expect(b.changesHash).not.toBe(changesHash);
    expect(b.untested).toBe(true);
    expect((await s.manager.applyPreview(id, "a")).failedChecks).toEqual(["test"]);
    expect(b.failedChecks).toEqual([]);
    const cb = await s.manager.checksPreview(id, "b");
    expect(cb.latest).toEqual({});
    expect(cb.fix).toBeUndefined(); // 버튼 정보는 a 미리보기에만
    expect((await s.manager.checksPreview(id, "a")).fix).toMatchObject({ eligible: false, reason: "수정은 한 번만 할 수 있습니다" });
    await expect(s.manager.startFix(id, { changesHash })).rejects.toBeInstanceOf(ExecStateError); // 2회째
    // 삭제: a·b 사본 모두
    const paths = executionPaths(env.root, id);
    await s.manager.delete(id);
    expect(existsSync(paths.workspace("a")) || existsSync(paths.workspace("b"))).toBe(false);
  });

  it("[RF1] 구현자 연속 실패 → fix_end failed, 상태 done, a 적용 가능. 2회째 409", async () => {
    const { s, id, changesHash } = await failedA(() => [{ type: "error", message: "망함" }]);
    await s.manager.startFix(id, { changesHash });
    await idle(s);
    expect((await s.store.get(id))!.meta.status).toBe("done");
    expect(await fixEnds(s, id)).toMatchObject([{ outcome: "failed" }]);
    await expect(s.manager.startFix(id, { changesHash })).rejects.toBeInstanceOf(ExecStateError);
    expect(await s.manager.apply(id, { changesHash, candidate: "a", confirmUntested: true, confirmFailedChecks: true, confirmOutOfPlan: true })).toMatchObject({ applied: 2 });
  });

  it("[RF2] 수정 중 이벤트 저장 실패 → 세션 상태는 failed가 아니라 done, a 미리보기 가능", async () => {
    const { s, id, changesHash } = await failedA();
    const orig = s.store.append.bind(s.store);
    vi.spyOn(s.store, "append").mockImplementation(async (sid, e) => {
      if (e.type === "workspace_ready") throw new Error("디스크 가득");
      return orig(sid, e);
    });
    await s.manager.startFix(id, { changesHash });
    await idle(s);
    const rec = (await s.store.get(id))!;
    expect(rec.events.some((e) => e.type === "error" && e.message.includes("이벤트 저장 실패"))).toBe(true);
    expect(rec.meta.status).toBe("done");
    expect((await s.manager.applyPreview(id, "a")).changesHash).toBe(changesHash);
  });

  it("[RF2] 종료 저장(done)이 실패해도 대비 종료가 done: 한 번 실패 → 디스크 done, 둘 다 실패 → 메모리 done", async () => {
    for (const times of [1, 2]) {
      const { s, id, changesHash } = await failedA();
      const orig = s.store.finish.bind(s.store);
      let left = times;
      vi.spyOn(s.store, "finish").mockImplementation(async (...a: Parameters<typeof orig>) => {
        if (left > 0) { left--; throw new Error("디스크 가득"); }
        return orig(...a);
      });
      await s.manager.startFix(id, { changesHash });
      await idle(s);
      expect(left).toBe(0);
      expect((await s.store.get(id))!.meta.status).toBe("done");
      expect((await s.manager.applyPreview(id, "a")).changesHash).toBe(changesHash);
      vi.restoreAllMocks();
      env.cleanup();
      env = makeEnv();
    }
  });

  it("[RF3] 재시작: fix_start만 남은 기록 → recoverFixes가 interrupted 1건, 2회째 409, a 적용 가능", async () => {
    const { s, id, changesHash } = await failedA();
    await s.store.append(id, { type: "fix_start", candidate: "b", from: "a", fromChangesHash: changesHash, scripts: ["test"], runIds: ["r1"], policyHint: false });
    const m2 = makeManager({ claude: s.claude, codex: s.codex }, s.root, { execRoot: env.root });
    expect(await m2.manager.recoverFixes()).toBe(1);
    expect(await m2.manager.recoverFixes()).toBe(0);
    const rec = (await m2.store.get(id))!;
    expect(rec.events.filter((e) => e.type === "fix_end")).toMatchObject([{ candidate: "b", outcome: "interrupted" }]);
    expect(rec.meta.status).toBe("done");
    await expect(m2.manager.startFix(id, { changesHash })).rejects.toBeInstanceOf(ExecStateError);
    expect(await m2.manager.apply(id, { changesHash, candidate: "a", confirmUntested: true, confirmFailedChecks: true, confirmOutOfPlan: true })).toMatchObject({ applied: 2 });
  });

  it("[RF3] 재시작: fix_end까지 저장되고 session_end 전에 죽은 기록도 닫는다 (fix_end는 그대로 1건)", async () => {
    const { s, id, changesHash } = await failedA();
    await s.store.append(id, { type: "fix_start", candidate: "b", from: "a", fromChangesHash: changesHash, scripts: ["test"], runIds: ["r1"], policyHint: false });
    await s.store.append(id, { type: "fix_end", candidate: "b", outcome: "failed" });
    const m2 = makeManager({ claude: s.claude, codex: s.codex }, s.root, { execRoot: env.root });
    expect(await m2.manager.recoverFixes()).toBe(1);
    expect(await m2.manager.recoverFixes()).toBe(0);
    const rec = (await m2.store.get(id))!;
    expect(rec.events.at(-1)).toMatchObject({ type: "session_end", status: "done" });
    expect(rec.events.filter((e) => e.type === "fix_end")).toMatchObject([{ outcome: "failed" }]);
  });

  it("수정 승인은 미리보기의 대상 runId에 묶인다: 그 뒤 재실행으로 대상이 바뀌면 409, fix_start 없음", async () => {
    const { s, id, changesHash } = await failedA();
    expect((await s.manager.checksPreview(id, "a")).fix).toMatchObject({ runIds: ["r1"] });
    await expect(s.manager.startFix(id, { changesHash, runIds: ["old"] })).rejects.toBeInstanceOf(StaleApprovalError);
    expect(await ev(s, id, "fix_start")).toEqual([]);
    expect(s.manager.runningId()).toBeNull();
    expect(await s.manager.startFix(id, { changesHash, runIds: ["r1"] })).toEqual({ id });
    await idle(s);
  });

  it("되돌리기는 화면이 본 적용 기록(startedAt)에 묶인다: 다른 적용이면 409, 원본 그대로", async () => {
    const confirm = { confirmUntested: true, confirmFailedChecks: true, confirmOutOfPlan: true };
    const { s, id, changesHash } = await failedA();
    await s.manager.apply(id, { changesHash, candidate: "a", ...confirm });
    const rec = (await s.store.get(id))!;
    const startedAt = changesView(rec.meta, rec.events, "a")!.apply!.startedAt;
    expect(typeof startedAt).toBe("string");
    const before = scanSource(env.src).baselineHash;
    await expect(s.manager.revert(id, "2000-01-01T00:00:00.000Z")).rejects.toBeInstanceOf(StaleApprovalError);
    expect(scanSource(env.src).baselineHash).toBe(before);
    expect(s.manager.runningId()).toBeNull();
    expect(await s.manager.revert(id, startedAt)).toMatchObject({ restored: 2 });
  });

  it("변경 없는 수정(b == a)은 a의 테스트 결과를 공유한다: b로 적용해도 실패 확인을 우회하지 못한다", async () => {
    const confirm = { confirmUntested: true, confirmOutOfPlan: true };
    const { s, id, changesHash } = await failedA(() => [{ type: "final", text: "안 고침" }]);
    await s.manager.startFix(id, { changesHash });
    await idle(s);
    const b = await s.manager.applyPreview(id, "b");
    expect(b.changesHash).toBe(changesHash);
    expect(b.failedChecks).toEqual(["test"]);
    await expect(s.manager.apply(id, { changesHash, candidate: "b", ...confirm })).rejects.toBeInstanceOf(ApplyInputError);
    expect(await s.manager.apply(id, { changesHash, candidate: "b", ...confirm, confirmFailedChecks: true })).toMatchObject({ applied: 2 });
  });

  it("대상 없음: timeout·정리 실패는 409", async () => {
    for (const over of [{ outcome: "timeout", exitCode: undefined }, { cleanupOk: false }]) {
      const { s, id, changesHash } = await failedA(fixed, over);
      expect((await s.manager.checksPreview(id, "a")).fix).toMatchObject({ eligible: false, reason: expect.stringContaining("실패한 테스트가 없습니다") });
      await expect(s.manager.startFix(id, { changesHash })).rejects.toBeInstanceOf(ExecStateError);
      expect(s.manager.runningId()).toBeNull();
    }
  });

  it("policyHint 실패도 허용, fix_start.policyHint true", async () => {
    const { s, id, changesHash } = await failedA(fixed, { policyHint: true }, "Error: connect EPERM 127.0.0.1:5173");
    expect((await s.manager.checksPreview(id, "a")).fix).toMatchObject({ eligible: true, policyHint: true });
    await s.manager.startFix(id, { changesHash });
    await idle(s);
    expect(await ev(s, id, "fix_start")).toMatchObject([{ policyHint: true }]);
    expect(s.claude.calls.findLast((c) => c.execution?.role === "implementer")!.prompt).toContain("격리 정책 때문일 수 있다");
  });

  it("[RF4] a를 적용한 세션은 수정 거부. 수정 뒤 a를 적용하면 b 적용 409, 되돌린 뒤엔 된다", async () => {
    const confirm = { confirmUntested: true, confirmFailedChecks: true, confirmOutOfPlan: true };
    const first = await failedA();
    await first.s.manager.apply(first.id, { changesHash: first.changesHash, candidate: "a", ...confirm });
    expect((await first.s.manager.checksPreview(first.id, "a")).fix).toMatchObject({ eligible: false, reason: expect.stringContaining("원본에 적용한") });
    await expect(first.s.manager.startFix(first.id, { changesHash: first.changesHash })).rejects.toBeInstanceOf(ExecStateError);
    env.cleanup();
    env = makeEnv();
    const { s, id, changesHash } = await failedA();
    await s.manager.startFix(id, { changesHash });
    await idle(s);
    const hashB = (await s.manager.applyPreview(id, "b")).changesHash;
    await s.manager.apply(id, { changesHash, candidate: "a", ...confirm });
    await expect(s.manager.apply(id, { changesHash: hashB, candidate: "b", ...confirm })).rejects.toBeInstanceOf(ExecStateError);
    await s.manager.revert(id);
    expect(await s.manager.apply(id, { changesHash: hashB, candidate: "b", ...confirm })).toMatchObject({ applied: 2 });
    expect(readFileSync(join(env.src, "lib", "b.ts"), "utf8")).toBe("export const b = 4;\n");
  });
});
