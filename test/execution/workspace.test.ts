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

const { isVerifiedWorkspace, prepareFixWorkspace, prepareWorkspace, removeWorkspace, removeWorkspaces, WorkspaceOwnershipError } = await import("../../server/execution/workspace.ts");
const { freezeCandidate, sourceWarning } = await import("../../server/execution/changes.ts");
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

describe("prepareFixWorkspace", () => {
  // 구현 결과 a를 고정하고, 계획 때처럼 integrity.json을 남긴다
  function fixed() {
    const ws = prepareWorkspace(approve(env.src), PLAN, env.root);
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(ws.dir, "new.ts"), "export const n = 1;\n");
    const { changesHash } = freezeCandidate(ws);
    const ap = ws.approval;
    writeFileSync(executionPaths(env.root, ws.id).integrity, JSON.stringify(ap.integrityEntries));
    const req = {
      root: ws.root, id: ws.id, source: ws.source, from: "a" as const, to: "b" as const, fromChangesHash: changesHash,
      ready: { planHash: ap.planHash, baselineHash: ap.baselineHash, excluded: ap.excluded }, plan: PLAN, approvedAt: ap.approvedAt,
    };
    return { ws, req, bDir: executionPaths(env.root, ws.id).workspace("b") };
  }

  it("a를 b로 복사하고 검증된 사본을 돌려준다", () => {
    const { ws, req } = fixed();
    const b = prepareFixWorkspace(req);
    expect(isVerifiedWorkspace(b)).toBe(true);
    expect(b.candidate).toBe("b");
    expect(b.snapshotDir).toBe(ws.snapshotDir);
    expect(readdirSync(b.dir).sort()).toEqual(readdirSync(ws.dir).sort());
    expect(readFileSync(join(b.dir, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(JSON.parse(readFileSync(join(b.dir, WORKSPACE_MARKER), "utf8"))).toMatchObject({ id: ws.id, candidate: "b" });
    expect(freezeCandidate(b).changesHash).toBe(req.fromChangesHash);
    expect(sourceWarning(b)).toBeUndefined();
    expect(removeWorkspace(b.root, b.id, "b")).toBe(true);
  });

  it("계획이 다르면 거부하고 b를 만들지 않는다", () => {
    const { req, bDir } = fixed();
    expect(() => prepareFixWorkspace({ ...req, plan: `${PLAN}!` })).toThrow(StaleApprovalError);
    expect(existsSync(bDir)).toBe(false);
  });

  it("고정 이후 a가 바뀌면 거부하고 b를 만들지 않는다", () => {
    const { ws, req, bDir } = fixed();
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 3;\n");
    expect(() => prepareFixWorkspace(req)).toThrow(StaleApprovalError);
    expect(existsSync(bDir)).toBe(false);
    expect(readFileSync(join(ws.dir, "a.ts"), "utf8")).toBe("export const a = 3;\n");
  });

  it("기준 스냅샷이 바뀌어도 거부한다", () => {
    const { ws, req, bDir } = fixed();
    writeFileSync(join(ws.snapshotDir, "lib", "b.ts"), "changed");
    expect(() => prepareFixWorkspace(req)).toThrow(StaleApprovalError);
    expect(existsSync(bDir)).toBe(false);
  });

  it("b가 이미 있으면 EEXIST이고 기존 b는 그대로 둔다", async () => {
    const { mkdirSync } = await import("node:fs");
    const { req, bDir } = fixed();
    mkdirSync(bDir);
    writeFileSync(join(bDir, "keep.txt"), "x");
    expect(() => prepareFixWorkspace(req)).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(readdirSync(bDir)).toEqual(["keep.txt"]);
  });

  it("복사 중 a가 바뀌면 b 대조에서 거부하고 b만 지운다", () => {
    const { ws, req, bDir } = fixed();
    hook.n = 0;
    hook.onCopy = (n) => { if (n === 1) writeFileSync(join(ws.dir, "new.ts"), "export const n = 9;\n"); };
    expect(() => prepareFixWorkspace(req)).toThrow(StaleApprovalError);
    expect(existsSync(bDir)).toBe(false);
    expect(existsSync(ws.dir)).toBe(true);
    expect(existsSync(ws.snapshotDir)).toBe(true);
  });

  it("소유 표시를 복사 전에 쓴다: 복사 중 서버가 죽어도 남은 b를 폐기·삭제할 수 있다", () => {
    const { req, bDir } = fixed();
    hook.n = 0;
    let markedDuringCopy = false;
    hook.onCopy = (n) => { if (n === 1) markedDuringCopy = existsSync(join(bDir, WORKSPACE_MARKER)); };
    prepareFixWorkspace(req);
    expect(markedDuringCopy).toBe(true);
    expect(JSON.parse(readFileSync(join(bDir, WORKSPACE_MARKER), "utf8"))).toMatchObject({ candidate: "b" });
  });

  it("원본 W가 바뀌어도 막지 않고 sourceWarning이 바뀐 경로를 알린다", () => {
    const { req } = fixed();
    writeFileSync(join(env.src, "a.ts"), "export const a = 100;\n");
    const b = prepareFixWorkspace(req);
    expect(sourceWarning(b)).toContain("a.ts");
  });
});

describe("removeWorkspace", () => {
  it("removeWorkspaces: 한 후보라도 소유 표시가 틀리면 아무것도 지우지 않는다 (a를 먼저 잃지 않게)", async () => {
    const { mkdirSync } = await import("node:fs");
    const ws = prepareWorkspace(approve(env.src), PLAN, env.root);
    const bDir = executionPaths(env.root, ws.id).workspace("b");
    mkdirSync(bDir); // 옛 순서에서 복사 중 죽은 b: 소유 표시 없음
    expect(() => removeWorkspaces(ws.root, ws.id, ["a", "b"])).toThrow(WorkspaceOwnershipError);
    expect(existsSync(ws.dir)).toBe(true);
    writeFileSync(join(bDir, WORKSPACE_MARKER), JSON.stringify({ id: ws.id, candidate: "b" }));
    removeWorkspaces(ws.root, ws.id, ["a", "b"]);
    expect(existsSync(ws.dir) || existsSync(bDir)).toBe(false);
  });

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
