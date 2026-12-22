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
