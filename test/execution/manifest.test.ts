import { chmodSync, mkdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffEntries, scanSource } from "../../server/execution/manifest.ts";
import { makeEnv } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

describe("scanSource", () => {
  it("제외 대상: .git·node_modules·.env·링크·.claude/settings*.json (최상위만 나열)", () => {
    const s = scanSource(env.src);
    expect(s.excluded.map((e) => e.path)).toEqual([".claude/settings.json", ".claude/settings.local.json", ".env", ".git", "node_modules", "out-link"]);
    expect(s.copyEntries.map((e) => e.path)).toEqual([".claude", "a.ts", "bin.dat", "lib", "lib/b.ts"]);
    // 제외 파일은 무결성 목록에 경로·해시·모드만
    const env1 = s.integrityEntries.find((e) => e.path === ".env")!;
    expect(Object.keys(env1).sort()).toEqual(["hash", "mode", "path"]);
    expect(s.integrityEntries.some((e) => e.path === "node_modules/x/index.js")).toBe(true);
  });

  it.each([
    ["새 파일", (d: string) => writeFileSync(join(d, "new.ts"), "x")],
    [".env", (d: string) => writeFileSync(join(d, ".env"), "SECRET=2\n")],
    [".git/config", (d: string) => writeFileSync(join(d, ".git", "config"), "[core]\nx=1\n")],
    [".git/index", (d: string) => writeFileSync(join(d, ".git", "index"), "IDX2")],
    ["node_modules", (d: string) => writeFileSync(join(d, "node_modules", "x", "index.js"), "2")],
    ["같은 크기 바이너리", (d: string) => writeFileSync(join(d, "bin.dat"), Buffer.from([1, 2, 3, 5]))],
    ["모드", (d: string) => chmodSync(join(d, "a.ts"), 0o755)],
    ["빈 폴더", (d: string) => mkdirSync(join(d, "empty"))],
    ["링크 대상", (d: string) => (unlinkSync(join(d, "out-link")), symlinkSync("/etc/hosts", join(d, "out-link")))],
  ])("%s 변경을 baselineHash가 감지한다", (_name, change) => {
    const before = scanSource(env.src);
    change(env.src);
    const after = scanSource(env.src);
    expect(after.baselineHash).not.toBe(before.baselineHash);
    expect(diffEntries(before.integrityEntries, after.integrityEntries).length).toBeGreaterThan(0);
  });

  it("제외 파일 변경은 copyHash를 바꾸지 않는다 (baselineHash와 따로 본다)", () => {
    const before = scanSource(env.src);
    writeFileSync(join(env.src, ".env"), "SECRET=2\n");
    expect(scanSource(env.src).copyHash).toBe(before.copyHash);
  });

  it("시각만 바뀌거나 링크 대상 내용이 바뀌면 그대로 (링크를 따라가지 않음)", () => {
    const before = scanSource(env.src);
    utimesSync(join(env.src, "a.ts"), new Date(2000, 1, 1), new Date(2000, 1, 1));
    writeFileSync(join(env.outside, "secret.txt"), "changed");
    expect(scanSource(env.src).baselineHash).toBe(before.baselineHash);
  });

  it("diffEntries는 바뀐 경로를 알려 준다", () => {
    const before = scanSource(env.src);
    writeFileSync(join(env.src, ".env"), "SECRET=2\n");
    writeFileSync(join(env.src, "new.ts"), "x");
    unlinkSync(join(env.src, "lib", "b.ts"));
    expect(diffEntries(before.integrityEntries, scanSource(env.src).integrityEntries)).toEqual([".env", "lib/b.ts", "new.ts"]);
  });
});

describe("comm 저장소가 원본", () => {
  it("data/·workspaces/는 복사 제외지만 baselineHash에는 들어간다. 외부 기록 저장은 해시 불변", () => {
    const comm = env.src;
    mkdirSync(join(comm, "data"));
    writeFileSync(join(comm, "data", "agents.json"), "[]");
    const before = scanSource(comm, { commRepo: comm });
    expect(before.excluded.map((e) => e.path)).toContain("data");
    // 실행 기록은 외부 저장 루트에 쓴다 → 원본 해시 그대로
    mkdirSync(join(env.root, "runs", "x"), { recursive: true });
    writeFileSync(join(env.root, "runs", "x", "integrity.json"), "{}");
    expect(scanSource(comm, { commRepo: comm }).baselineHash).toBe(before.baselineHash);
    // comm 기록(data/agents.json)이 바뀌면 원본이 바뀐 것
    writeFileSync(join(comm, "data", "agents.json"), "[1]");
    const after = scanSource(comm, { commRepo: comm });
    expect(after.baselineHash).not.toBe(before.baselineHash);
    expect(after.copyHash).toBe(before.copyHash);
  });

  it("원본이 comm의 상위면 그 하위 data/를 제외한다", () => {
    mkdirSync(join(env.src, "comm", "data"), { recursive: true });
    const s = scanSource(env.src, { commRepo: join(env.src, "comm") });
    expect(s.excluded.find((e) => e.path === "comm/data")?.reason).toBe("comm 기록");
  });
});
