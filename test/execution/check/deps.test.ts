import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDeps, hashModules } from "../../../server/execution/check/deps.ts";
import { hashEntries } from "../../../server/execution/manifest.ts";

type Pkg = Record<string, unknown>;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(join(tmpdir(), "deps-")); dirs.push(d); return d; };
const w = (f: string, v: unknown) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v)); };

const ROOT = { name: "p", version: "1.0.0", dependencies: { x: "^1.0.0" } };
const X = { version: "1.0.0", resolved: "https://r/x-1.0.0.tgz", integrity: "sha512-x" };

/** 원본 W(설치됨)와 후보. over로 lock·hidden·후보 package.json을 덮는다 */
function project(o: { lock?: Pkg; hidden?: Pkg | null; pkg?: Pkg; installed?: Record<string, Pkg> } = {}) {
  const src = mk(), cand = mk();
  const packages = o.lock ?? { "": ROOT, "node_modules/x": X };
  const lock = { name: "p", version: "1.0.0", lockfileVersion: 3, requires: true, packages };
  for (const d of [src, cand]) { w(join(d, "package.json"), o.pkg ?? ROOT); w(join(d, "package-lock.json"), lock); }
  const hidden = o.hidden === undefined ? Object.fromEntries(Object.entries(packages).filter(([k]) => k)) : o.hidden;
  if (hidden) w(join(src, "node_modules", ".package-lock.json"), { name: "p", version: "1.0.0", lockfileVersion: 3, requires: true, packages: hidden });
  for (const [k, v] of Object.entries(o.installed ?? { "node_modules/x": { name: "x", version: "1.0.0" } })) w(join(src, k, "package.json"), v);
  return { src, cand };
}
const reasons = async (p: { src: string; cand: string }) => { const r = await checkDeps(p.src, p.cand); return r.ok ? [] : r.reasons; };

describe("checkDeps 차단 사유", () => {
  it("후보 .npmrc", async () => { const p = project(); w(join(p.cand, ".npmrc"), "x"); expect(await reasons(p)).toContain("후보에 .npmrc가 있음"); });
  it("lockfile 없음", async () => { const p = project(); rmSync(join(p.cand, "package-lock.json")); expect(await reasons(p)).toContain("lockfile 없음"); });
  it("lockfile v3 아님", async () => {
    const p = project(); w(join(p.cand, "package-lock.json"), { lockfileVersion: 2, packages: { "": ROOT } });
    expect(await reasons(p)).toContain("lockfile v3 아님");
  });
  it("package.json과 lockfile 루트가 다름", async () => {
    const p = project(); w(join(p.cand, "package.json"), { ...ROOT, dependencies: { x: "^2.0.0" } });
    expect(await reasons(p)).toContain("package.json과 lockfile 루트가 다름");
  });
  it("의존성 키 순서만 다르면 같은 루트", async () => {
    const pkg = { ...ROOT, dependencies: { x: "^1.0.0", y: "^1.0.0" } }, rev = { ...ROOT, dependencies: { y: "^1.0.0", x: "^1.0.0" } };
    const p = project({ pkg, lock: { "": rev, "node_modules/x": X, "node_modules/y": { ...X, resolved: "https://r/y-1.0.0.tgz" } }, installed: { "node_modules/x": { name: "x", version: "1.0.0" }, "node_modules/y": { name: "y", version: "1.0.0" } } });
    expect(await reasons(p)).toEqual([]);
  });
  it("workspaces", async () => { const p = project({ pkg: { ...ROOT, workspaces: ["a"] } }); expect(await reasons(p)).toContain("workspaces 사용"); });
  it("link 항목", async () => {
    const p = project({ lock: { "": ROOT, "node_modules/x": { resolved: "../x", link: true } } });
    expect(await reasons(p)).toContain("link 항목: node_modules/x");
  });
  it(".package-lock.json 없음", async () => { const p = project({ hidden: null }); expect(await reasons(p)).toContain(".package-lock.json 없음"); });
  it("설치 불일치: integrity", async () => {
    const p = project({ hidden: { "node_modules/x": { ...X, integrity: "sha512-y" } } });
    expect(await reasons(p)).toContain("설치 불일치: node_modules/x");
  });
  it("설치 불일치: 실제 버전", async () => {
    const p = project({ installed: { "node_modules/x": { name: "x", version: "1.0.1" } } });
    expect(await reasons(p)).toContain("설치 불일치: node_modules/x");
  });
  it("번들 항목은 version만 본다", async () => {
    const lock = { "": ROOT, "node_modules/x": X, "node_modules/x/node_modules/b": { version: "2.0.0", inBundle: true } };
    const p = project({ lock, hidden: { "node_modules/x": X, "node_modules/x/node_modules/b": { version: "2.0.0", inBundle: true, resolved: "other" } }, installed: { "node_modules/x": { name: "x", version: "1.0.0" }, "node_modules/x/node_modules/b": { name: "b", version: "2.0.0" } } });
    expect(await reasons(p)).toEqual([]);
  });
  it("이름 불일치", async () => {
    const p = project({ installed: { "node_modules/x": { name: "evil", version: "1.0.0" } } });
    expect(await reasons(p)).toContain("이름 불일치: node_modules/x");
  });
  it("누락", async () => { const p = project({ installed: {} }); expect(await reasons(p)).toContain("누락: node_modules/x"); });
  it("현재 플랫폼에 해당 없는 optional 누락은 통과", async () => {
    const other = process.platform === "darwin" ? "win32" : "darwin";
    const lock = { "": ROOT, "node_modules/x": X, "node_modules/y": { version: "1.0.0", optional: true, os: [other] } };
    const p = project({ lock, hidden: { "node_modules/x": X } });
    expect(await reasons(p)).toEqual([]);
  });
  it("현재 플랫폼 optional 누락은 차단", async () => {
    const lock = { "": ROOT, "node_modules/x": X, "node_modules/y": { version: "1.0.0", optional: true, os: [process.platform] } };
    const p = project({ lock, hidden: { "node_modules/x": X } });
    expect(await reasons(p)).toContain("누락: node_modules/y");
  });
  it("목록 밖 패키지", async () => {
    const p = project({ installed: { "node_modules/x": { name: "x", version: "1.0.0" }, "node_modules/@s/y": { name: "@s/y", version: "1.0.0" } } });
    mkdirSync(join(p.src, "node_modules", ".bin"));
    expect(await reasons(p)).toEqual(["목록 밖 패키지: node_modules/@s/y"]);
  });
  it("node_modules 안 패키지 링크", async () => {
    const p = project({ installed: {} });
    mkdirSync(join(p.src, "node_modules"), { recursive: true });
    symlinkSync(mk(), join(p.src, "node_modules", "x"));
    expect(await reasons(p)).toContain("link 항목: node_modules/x");
  });
  // 미룬 minor M5: 예외(500) 대신 차단 사유, 링크를 따라 밖을 읽지 않음
  it("@scope가 파일이면 사유로", async () => {
    const p = project(); writeFileSync(join(p.src, "node_modules", "@s"), "x");
    expect(await reasons(p)).toContain("폴더가 아닌 항목: node_modules/@s");
  });
  it("@scope가 링크면 따라가지 않고 link 항목", async () => {
    const p = project(); const out = mk(); w(join(out, "y", "package.json"), { name: "@s/y", version: "1.0.0" });
    symlinkSync(out, join(p.src, "node_modules", "@s"));
    const r = await reasons(p);
    expect(r).toContain("link 항목: node_modules/@s");
    expect(r.some((x) => x.includes("@s/y"))).toBe(false);
  });
  it("node_modules 자체가 링크면 link 항목", async () => {
    const p = project({ installed: {}, hidden: null }); const out = mk(); w(join(out, "x", "package.json"), { name: "x", version: "1.0.0" });
    symlinkSync(out, join(p.src, "node_modules"));
    expect(await reasons(p)).toContain("link 항목: node_modules");
  });
});

describe("checkDeps 통과·모듈 해시", () => {
  it("zero-dep: node_modules 없음 → 빈 해시", async () => {
    const p = project({ lock: { "": { name: "p", version: "1.0.0" } }, pkg: { name: "p", version: "1.0.0" }, hidden: null, installed: {} });
    expect(await checkDeps(p.src, p.cand)).toEqual({ ok: true, depsHash: hashEntries([]) });
  });
  it("정상 1개: 같은 입력이면 같은 해시", async () => {
    const p = project();
    const a = await checkDeps(p.src, p.cand), b = await checkDeps(p.src, p.cand);
    expect(a.ok).toBe(true);
    expect(a).toEqual(b);
  });
  it(".cache만 바뀌면 해시 같음, 패키지 파일이 바뀌면 다름", async () => {
    const p = project(); const nm = join(p.src, "node_modules");
    const h0 = await hashModules(nm);
    w(join(nm, ".cache", "x"), "1");
    expect(await hashModules(nm)).toBe(h0);
    w(join(nm, "x", "index.js"), "1");
    expect(await hashModules(nm)).not.toBe(h0);
  });
  it("해시 계산 중에도 이벤트 루프가 돈다", async () => {
    const d = mk();
    for (let i = 0; i < 2000; i++) w(join(d, `p${i % 50}`, `f${i}.js`), String(i));
    let ticked = false, doneFirst = false;
    setTimeout(() => { ticked = true; }, 0);
    await hashModules(d).then(() => { doneFirst = !ticked; });
    expect(doneFirst).toBe(false);
  });
});
