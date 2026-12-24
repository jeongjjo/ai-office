import { describe, expect, it } from "vitest";
import { checkHashOf, classifyChanges, openRuns } from "../../../server/execution/check/status.ts";
import type { SessionEvent } from "../../../server/types.ts";

describe("classifyChanges", () => {
  const c = (path: string, type: "added" | "modified" | "deleted" = "modified") => ({ path, type });
  it("새 테스트는 추가, 기존 테스트·설정·테스트 폴더·lockfile은 기준 변경", () => {
    const r = classifyChanges([c("src/a.test.ts", "added"), c("src/b.spec.ts"), c("vite.config.ts"), c("tsconfig.build.json"), c("x/__snapshots__/a.snap"), c("test/helpers.ts"), c("Scripts/run.sh"), c("package-lock.json"), c("src/app.ts")], []);
    expect(r.added).toEqual(["src/a.test.ts"]);
    expect(r.baselineChanged).toEqual(["src/b.spec.ts", "vite.config.ts", "tsconfig.build.json", "x/__snapshots__/a.snap", "test/helpers.ts", "Scripts/run.sh", "package-lock.json"]);
  });
  it("스크립트·훅이 부르는 파일 (따옴표·./·대소문자·NFD 무시)", () => {
    const nfd = "한.js".normalize("NFD");
    const r = classifyChanges([c("Run.js"), c(nfd), c("other.js")], [{ script: "test", body: "node './run.js' && node 한.js", pre: "true" }]);
    expect(r.baselineChanged).toEqual(["Run.js", nfd]);
  });
});

describe("checkHashOf·openRuns", () => {
  it("입력 하나만 달라도 해시가 다르다", () => {
    const a = { changesHash: "c", candidateHash: "k", depsHash: "d", script: "test" };
    expect(checkHashOf(a)).toBe(checkHashOf({ ...a }));
    for (const k of Object.keys(a) as (keyof typeof a)[]) expect(checkHashOf({ ...a, [k]: "z" })).not.toBe(checkHashOf(a));
  });
  it("checks_end가 없는 시작만", () => {
    const s = (runId: string): SessionEvent => ({ type: "checks_start", runId, candidate: "a", changesHash: "c", checkHash: "h", script: "test" });
    const e: SessionEvent = { type: "checks_end", runId: "r1", candidate: "a", changesHash: "c", checkHash: "h", script: "test", outcome: "passed", durationMs: 1, outputBytes: 0, truncated: false, baselineChanged: [], cleanupOk: true };
    expect(openRuns([s("r1"), e, s("r2")]).map((x) => x.runId)).toEqual(["r2"]);
  });
});
