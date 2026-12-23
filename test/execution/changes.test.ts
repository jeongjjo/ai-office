import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CandidateRejectedError, freezeCandidate, lineOps, rescanChangesHash, sourceWarning, unifiedHunks } from "../../server/execution/changes.ts";
import { makeEnv, workspace } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

describe("freezeCandidate", () => {
  it("추가·수정·삭제와 diff, 제외 규칙 없이 .env·node_modules도 변경으로 본다", () => {
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(ws.dir, ".env"), "NEW=1\n");
    mkdirSync(join(ws.dir, "node_modules"));
    unlinkSync(join(ws.dir, "lib", "b.ts"));
    writeFileSync(join(ws.dir, "bin.dat"), Buffer.from([0, 9, 9, 9]));
    const f = freezeCandidate(ws);
    expect(f.changes.map((c) => `${c.type} ${c.path}`)).toEqual(["added .env", "modified a.ts", "modified bin.dat", "deleted lib/b.ts", "added node_modules"]);
    expect(f.diff).toContain("-export const a = 1;\n+export const a = 2;");
    expect(f.diff).toContain("바이너리 파일 변경됨 (4 → 4 바이트)");
    expect(f.diff).toContain("+++ /dev/null");
  });

  it("변경 없으면 빈 목록, 같은 상태면 같은 해시", () => {
    const ws = workspace(env);
    expect(freezeCandidate(ws).changes).toEqual([]);
    expect(freezeCandidate(ws).changesHash).toBe(freezeCandidate(ws).changesHash);
  });

  it("후보에 새 링크가 생기면 거부", () => {
    const ws = workspace(env);
    symlinkSync(join(env.outside, "secret.txt"), join(ws.dir, "leak"));
    expect(() => freezeCandidate(ws)).toThrow(CandidateRejectedError);
  });

  it("검증되지 않은 사본 객체는 거부", () => {
    const ws = workspace(env);
    expect(() => freezeCandidate({ ...ws })).toThrow(/검증된 작업 사본/);
  });
});

describe("rescanChangesHash", () => {
  it("스냅샷·사본 재스캔 해시가 고정 해시와 같고, 고정 뒤 사본이 바뀌면 달라진다. 파일별 diff", () => {
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(ws.dir, "new.ts"), "x\n");
    const f = freezeCandidate(ws);
    expect(f.files.map((x) => `${x.type} ${x.path}`)).toEqual(["modified a.ts", "added new.ts"]);
    expect(f.files[0]!.diff).toContain("+export const a = 2;");
    expect(f.files[1]!.diff).not.toContain("a.ts");
    expect(f.files[1]!.diff).toBe("--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,1 @@\n+x"); // 빈 줄 삭제(-)가 끼지 않는다
    expect(rescanChangesHash(ws.snapshotDir, ws.dir)).toBe(f.changesHash);
    writeFileSync(join(ws.dir, "new.ts"), "y\n");
    expect(rescanChangesHash(ws.snapshotDir, ws.dir)).not.toBe(f.changesHash);
  });
});

describe("diff 생략 (적대적 리뷰 회귀 3)", () => {
  it("25만 줄 파일 추가·삭제도 예외 없이 고정하고 줄 수 한도를 넘으면 생략(omitted)", () => {
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "huge.txt"), "line\n".repeat(250_000));
    unlinkSync(join(ws.dir, "a.ts"));
    const f = freezeCandidate(ws);
    const huge = f.files.find((x) => x.path === "huge.txt")!;
    expect(huge.omitted).toBe(true);
    expect(huge.diff).toContain("diff 생략");
    expect(huge.diff.length).toBeLessThan(1000);
    expect(f.files.find((x) => x.path === "a.ts")!.omitted).toBeUndefined(); // 작은 삭제는 그대로
  });

  it("바이너리 변경·삭제는 내용을 못 보여 주므로 omitted", () => {
    writeFileSync(join(env.src, "img.bin"), Buffer.from([0, 255, 1, 2])); // 0바이트 = 바이너리 (fixture bin.dat은 UTF-8로 읽힘)
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "img.bin"), Buffer.from([0, 255, 9, 9])); // 같은 크기 변경
    const f = freezeCandidate(ws);
    expect(f.files[0]).toMatchObject({ path: "img.bin", type: "modified", omitted: true });
    unlinkSync(join(ws.dir, "img.bin"));
    expect(freezeCandidate(ws).files[0]).toMatchObject({ path: "img.bin", type: "deleted", omitted: true });
  });
});

describe("diff 바이트 한도 (적대적 리뷰 회귀 4)", () => {
  it("한 줄짜리 큰 텍스트·큰 바이너리 삭제는 읽기 전에 크기로 생략", () => {
    writeFileSync(join(env.src, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 0));
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "min.js"), "x".repeat(3 * 1024 * 1024)); // 줄 1개
    unlinkSync(join(ws.dir, "big.bin"));
    const f = freezeCandidate(ws);
    for (const path of ["big.bin", "min.js"]) {
      const x = f.files.find((y) => y.path === path)!;
      expect(x.omitted).toBe(true);
      expect(x.diff).toMatch(/파일이 큼 \(\d+ → \d+ 바이트\)/); // 크기 분기 (읽었다면 바이너리·줄 수 문구)
      expect(x.diff.length).toBeLessThan(500);
    }
  });

  it("후보 전체 diff 누적 한도를 넘으면 그 뒤 파일은 생략", () => {
    const ws = workspace(env);
    const body = ("y".repeat(99) + "\n").repeat(9000); // 900KB, 9000줄
    for (let i = 0; i < 8; i++) writeFileSync(join(ws.dir, `f${i}.txt`), body);
    const f = freezeCandidate(ws);
    const total = f.files.reduce((n, x) => n + x.diff.length, 0);
    expect(total).toBeLessThan(6 * 1024 * 1024);
    expect(f.files.some((x) => x.omitted && /전체 diff 한도/.test(x.diff))).toBe(true);
    expect(f.files.filter((x) => !x.omitted).length).toBeGreaterThan(0);
  });
});

describe("sourceWarning", () => {
  it("고정 후 원본이 바뀌면 경고", () => {
    const ws = workspace(env);
    freezeCandidate(ws);
    expect(sourceWarning(ws)).toBeUndefined();
    writeFileSync(join(env.src, ".git", "index"), "IDX9");
    expect(sourceWarning(ws)).toMatch(/\.git\/index/);
  });
});

describe("unified diff", () => {
  it("문맥 3줄 hunk", () => {
    const a = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const b = [...a];
    b[10] = "X";
    expect(unifiedHunks(lineOps(a, b)!)).toEqual(["@@ -8,7 +8,7 @@", " l7", " l8", " l9", "-l10", "+X", " l11", " l12", " l13"]);
    expect(unifiedHunks(lineOps([], ["n"])!)).toEqual(["@@ -0,0 +1,1 @@", "+n"]);
  });
});
