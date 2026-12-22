import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 복사 중 원본 변경을 재현한다: n번째 copyFileSync 호출 직후 onCopy 실행
const hook = vi.hoisted(() => ({ onCopy: undefined as undefined | ((n: number) => void), n: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    copyFileSync: ((...a: Parameters<typeof orig.copyFileSync>) => {
      orig.copyFileSync(...a);
      hook.onCopy?.(++hook.n);
    }) as typeof orig.copyFileSync,
  };
});

const { prepareWorkspace, removeWorkspace, WorkspaceOwnershipError } = await import("../../server/execution/workspace.ts");
const { StaleApprovalError, planHashOf } = await import("../../server/execution/approval.ts");
const { WORKSPACE_MARKER } = await import("../../server/execution/manifest.ts");
const { executionPaths } = await import("../../server/execution/storage.ts");
const { approve, makeEnv, PLAN } = await import("./helpers.ts");

let env: ReturnType<typeof makeEnv>;
beforeEach(() => {
  env = makeEnv();
  hook.onCopy = undefined;
  hook.n = 0;
});
afterEach(() => env.cleanup());

const wsDir = (id: string) => executionPaths(env.root, id).workspace("a");

describe("prepareWorkspace", () => {
  it("제외 파일이 있는 정상 원본: 복사 대상만 사본·스냅샷에, 소유 표시는 사본에만", () => {
    const a = approve(env.src);
    const ws = prepareWorkspace(a, PLAN, env.root);
    expect(readdirSync(ws.dir).sort()).toEqual([".claude", WORKSPACE_MARKER, "a.ts", "bin.dat", "lib"]);
    expect(readdirSync(join(ws.dir, ".claude"))).toEqual([]);
    expect(readdirSync(ws.snapshotDir).sort()).toEqual([".claude", "a.ts", "bin.dat", "lib"]);
    expect(JSON.parse(readFileSync(join(ws.dir, WORKSPACE_MARKER), "utf8"))).toMatchObject({ id: a.id, candidate: "a" });
    expect(lstatSync(join(ws.dir, "a.ts")).isSymbolicLink()).toBe(false);
    expect(statSync(join(ws.dir, "a.ts")).mode & 0o777).toBe(statSync(join(env.src, "a.ts")).mode & 0o777);
  });

  it("계획이 승인 때와 다르면 거부", () => {
    const a = approve(env.src);
    expect(() => prepareWorkspace(a, `${PLAN}!`, env.root)).toThrow(StaleApprovalError);
    expect(existsSync(wsDir(a.id))).toBe(false);
  });

  it.each([".env", ".git/index", "a.ts"])("승인 후·복사 전 원본 변경(%s)은 거부하고 사본을 지운다", (p) => {
    const a = approve(env.src);
    writeFileSync(join(env.src, p), "changed");
    expect(() => prepareWorkspace(a, PLAN, env.root)).toThrow(StaleApprovalError);
    expect(existsSync(wsDir(a.id))).toBe(false);
    expect(existsSync(executionPaths(env.root, a.id).baseline)).toBe(false);
  });

  it("복사 중 제외 파일만 바뀌어도 거부 (사본은 맞아도 원본 전체를 다시 본다)", () => {
    const a = approve(env.src);
    hook.onCopy = (n) => n === 1 && writeFileSync(join(env.src, ".git", "index"), "IDX-during");
    expect(() => prepareWorkspace(a, PLAN, env.root)).toThrow(/원본이 바뀌었다/);
    expect(existsSync(wsDir(a.id))).toBe(false);
  });

  it("복사 중 아직 안 복사한 파일이 바뀌면 사본 대조에서 거부", () => {
    const a = approve(env.src);
    hook.onCopy = (n) => n === 1 && writeFileSync(join(env.src, "lib", "b.ts"), "changed");
    expect(() => prepareWorkspace(a, PLAN, env.root)).toThrow(/사본이 승인된 원본과 다르다/);
  });

  it("같은 후보 사본을 두 번 만들지 않는다", () => {
    const a = approve(env.src);
    prepareWorkspace(a, PLAN, env.root);
    expect(() => prepareWorkspace(a, PLAN, env.root)).toThrow(/EEXIST/);
  });

  it("저장 루트가 원본 안이면 거부", () => {
    const a = approve(env.src);
    expect(() => prepareWorkspace(a, PLAN, join(env.src, "store"))).toThrow(/겹친다/);
    expect(planHashOf(PLAN)).toBe(a.planHash);
  });
});

describe("removeWorkspace", () => {
  it("소유 표시가 맞으면 지우고, 없으면 false, 다른 실행 표시·링크면 지우지 않는다", async () => {
    const { symlinkSync, mkdirSync } = await import("node:fs");
    const ws = prepareWorkspace(approve(env.src), PLAN, env.root);
    writeFileSync(join(ws.dir, WORKSPACE_MARKER), JSON.stringify({ id: "other", candidate: "a" }));
    expect(() => removeWorkspace(ws.root, ws.id)).toThrow(WorkspaceOwnershipError);
    expect(existsSync(ws.dir)).toBe(true);
    writeFileSync(join(ws.dir, WORKSPACE_MARKER), JSON.stringify({ id: ws.id, candidate: "a" }));
    expect(removeWorkspace(ws.root, ws.id)).toBe(true);
    expect(existsSync(ws.dir)).toBe(false);
    expect(existsSync(ws.snapshotDir)).toBe(true); // runs/<id>는 보존
    expect(removeWorkspace(ws.root, ws.id)).toBe(false);
    const linkDir = executionPaths(ws.root, "lnk").workspace("a");
    mkdirSync(join(linkDir, ".."), { recursive: true });
    symlinkSync(env.outside, linkDir);
    expect(() => removeWorkspace(ws.root, "lnk")).toThrow(WorkspaceOwnershipError);
    expect(existsSync(join(env.outside, "secret.txt"))).toBe(true);
  });
});
