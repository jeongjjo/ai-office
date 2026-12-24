import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { candidateHashOf, CheckCopyError, isVerifiedCheckCopy, prepareCheckCopy, removeCheckRun, type CheckInput } from "../../../server/execution/check/copy.ts";
import { hashModules } from "../../../server/execution/check/deps.ts";
import { hashEntries, scanTree, WORKSPACE_MARKER } from "../../../server/execution/manifest.ts";
import { executionPaths } from "../../../server/execution/storage.ts";
import { WorkspaceOwnershipError } from "../../../server/execution/workspace.ts";
import { makeRoot, shortTmpOk } from "./fixture.ts";

const w = (f: string, v: string) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, v); };

/** 원본(node_modules 있음)·후보(소유 표시 있음) */
async function setup(name: string) {
  const root = makeRoot();
  const source = join(root, `src-${name}`), cand = join(root, `cand-${name}`);
  const pkg = JSON.stringify({ name: "p", scripts: { test: "node t.js", pretest: "echo pre", typecheck: "true" } });
  for (const d of [source, cand]) { w(join(d, "package.json"), pkg); w(join(d, "t.js"), "1"); }
  w(join(cand, WORKSPACE_MARKER), "{}");
  w(join(source, "node_modules", "x", "cli.js"), "x");
  mkdirSync(join(source, "node_modules", ".bin"));
  symlinkSync("../x/cli.js", join(source, "node_modules", ".bin", "x"));
  w(join(source, "node_modules", ".cache", "junk"), "j");
  const input: CheckInput = { root, id: "e1", runId: `r${name}`, candidateDir: cand, candidateHash: candidateHashOf(cand), source, depsHash: await hashModules(join(source, "node_modules")), script: "test" };
  return { root, source, cand, input };
}
const gone = (input: CheckInput) => !existsSync(executionPaths(input.root, input.id).check(input.runId));

describe.runIf(shortTmpOk)("prepareCheckCopy", () => {
  it("후보·모듈을 복사하고 짧은 tmp·프로필·스크립트를 준비한다", async () => {
    const { input, source } = await setup("ok");
    const c = await prepareCheckCopy(input);
    expect(isVerifiedCheckCopy(c)).toBe(true);
    expect(isVerifiedCheckCopy({ ...c })).toBe(false);
    const own = scanTree(c.copy).filter((e) => e.path !== "node_modules" && !e.path.startsWith("node_modules/"));
    expect(hashEntries(own)).toBe(input.candidateHash);
    expect(existsSync(join(c.copy, WORKSPACE_MARKER))).toBe(false);
    expect(await hashModules(join(c.copy, "node_modules"))).toBe(await hashModules(join(source, "node_modules")));
    expect(readlinkSync(join(c.copy, "node_modules", ".bin", "x"))).toBe("../x/cli.js");
    expect(existsSync(join(c.copy, "node_modules", ".cache"))).toBe(false);
    expect(c.tmp).toMatch(/^\/private\/tmp\/comm-[A-Za-z0-9]{6}$/);
    const sb = readFileSync(c.profilePath, "utf8");
    for (const d of [c.copy, c.home, c.tmp]) expect(sb).toContain(JSON.stringify(d));
    expect(c.scriptBody).toBe("node t.js");
    expect(c.hooks).toEqual({ pre: "echo pre" });
    expect(c.homeProbe).toBe(join(c.home, ".reap-probe"));
    expect(c.sibProbe).toBe(join(c.runDir, ".reap-sibling"));
    expect(removeCheckRun(input.root, input.id, input.runId)).toBe(true);
    expect(gone(input)).toBe(true);
    expect(existsSync(c.tmp)).toBe(false);
  });

  const rejects = async (input: CheckInput) => {
    await expect(prepareCheckCopy(input)).rejects.toThrow(CheckCopyError);
    expect(gone(input)).toBe(true);
  };
  it("후보 해시가 다르면 거부", async () => { const { input } = await setup("h"); await rejects({ ...input, candidateHash: "0".repeat(64) }); });
  it("승인 뒤 모듈이 바뀌면 거부", async () => {
    const { input, source } = await setup("m");
    w(join(source, "node_modules", "x", "cli.js"), "changed");
    await rejects(input);
  });
  it("node_modules 안 링크가 밖을 가리키면 거부", async () => {
    const { input, source } = await setup("l");
    symlinkSync("../../../outside.js", join(source, "node_modules", ".bin", "evil"));
    await rejects({ ...input, depsHash: await hashModules(join(source, "node_modules")) });
  });
  it("node_modules 안 절대 링크는 원본 안을 가리켜도 거부 (사본에서 원본을 가리킴)", async () => {
    const { input, source } = await setup("a");
    symlinkSync(join(source, "node_modules", "x", "cli.js"), join(source, "node_modules", ".bin", "abs"));
    await rejects({ ...input, depsHash: await hashModules(join(source, "node_modules")) });
  });
  it("상대 링크를 조합해 실제로 node_modules 밖을 가리키면 거부", async () => {
    const { input, source } = await setup("c");
    symlinkSync(".", join(source, "node_modules", "self"));
    symlinkSync("self/../package.json", join(source, "node_modules", "esc")); // 문자열로는 node_modules/package.json, 실제는 루트 package.json
    w(join(source, "node_modules", "package.json"), "{}"); // 문자열 정규화 대상도 있게 해서 JS realpath가 안쪽 경로를 돌려주게 한다
    await rejects({ ...input, depsHash: await hashModules(join(source, "node_modules")) });
  });
  it("후보에 node_modules가 있으면 거부", async () => {
    const { input, cand } = await setup("n");
    w(join(cand, "node_modules", "y", "a.js"), "y");
    await rejects({ ...input, candidateHash: candidateHashOf(cand) });
  });
  it("스크립트가 없으면 거부", async () => {
    const { input, cand } = await setup("s");
    w(join(cand, "package.json"), JSON.stringify({ name: "p", scripts: {} }));
    await rejects({ ...input, candidateHash: candidateHashOf(cand) });
  });
  it("runDir이 이미 있으면 거부하고 남의 폴더는 지우지 않는다", async () => {
    const { input } = await setup("e");
    const dir = executionPaths(input.root, input.id).check(input.runId);
    mkdirSync(dir, { recursive: true });
    await expect(prepareCheckCopy(input)).rejects.toThrow(CheckCopyError);
    expect(lstatSync(dir).isDirectory()).toBe(true);
  });
});

describe.runIf(shortTmpOk)("removeCheckRun", () => {
  it("없으면 false", async () => { const { input } = await setup("x"); expect(removeCheckRun(input.root, input.id, input.runId)).toBe(false); });
  it("사본 안에 쓰기 금지 폴더가 있어도 지운다", async () => {
    const { input } = await setup("ro");
    const c = await prepareCheckCopy(input);
    w(join(c.copy, "ro", "f"), "x");
    chmodSync(join(c.copy, "ro"), 0o555);
    expect(removeCheckRun(input.root, input.id, input.runId)).toBe(true);
    expect(existsSync(c.runDir)).toBe(false);
  });

  it("표시의 tmp가 짧은 tmp 형식이 아니면 아무것도 지우지 않는다", async () => {
    const { input } = await setup("t");
    const c = await prepareCheckCopy(input);
    const marker = join(c.runDir, ".comm-check");
    writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), tmp: "/private/tmp/other" }));
    expect(() => removeCheckRun(input.root, input.id, input.runId)).toThrow(WorkspaceOwnershipError);
    expect(existsSync(c.runDir)).toBe(true);
    expect(existsSync(c.tmp)).toBe(true);
    rmSync(c.tmp, { recursive: true, force: true });
  });
});
