import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { hashEntries, scanTree } from "../../../server/execution/manifest.ts";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeCheckRun } from "../../../server/execution/check/copy.ts";
import { helperAvailable } from "../../../server/execution/check/helper.ts";
import { selfCheck } from "../../../server/execution/check/selfCheck.ts";
import { checkCopy, darwin, makeRoot, shortTmpOk } from "./fixture.ts";

const ok = darwin && helperAvailable() && shortTmpOk;

describe.runIf(ok)("selfCheck", () => {
  const root = ok ? makeRoot() : "";
  const made: string[] = [];
  afterAll(() => { for (const r of made) removeCheckRun(root, "e1", r); });
  const copy = async (r: string) => { made.push(r); return checkCopy(root, r); };

  it("시험 프로세스를 띄우지 못하면 서버를 죽이지 않고 실패로 끝난다", async () => {
    const c = await copy("s6");
    rmSync(c.copy, { recursive: true }); // cwd가 없으면 spawn이 error 이벤트를 낸다
    expect((await selfCheck(c, { root })).ok).toBe(false);
  }, 30_000);

  it("실제 프로필이면 통과", async () => {
    const c = await copy("s1");
    expect(await selfCheck(c, { root })).toEqual({ ok: true, failures: [] });
  }, 30_000);

  it("사본을 바꾸지 않는다 (같은 이름 후보 파일 보존, 흔적 없음)", async () => {
    made.push("s5");
    const c = await checkCopy(root, "s5", { test: "node -e 0" }, { ".selfcheck": "orig" });
    const before = hashEntries(scanTree(c.copy)), homeBefore = hashEntries(scanTree(c.home).filter((e) => e.path !== ".reap-probe"));
    expect((await selfCheck(c, { root })).ok).toBe(true);
    expect(hashEntries(scanTree(c.copy))).toBe(before);
    expect(hashEntries(scanTree(c.home).filter((e) => e.path !== ".reap-probe"))).toBe(homeBefore);
    expect(readdirSync(c.tmp)).toEqual([]);
  }, 30_000);

  it("느슨한 프로필이면 localhost·사본 밖 쓰기·HOME 읽기가 실패", async () => {
    const c = await copy("s2");
    const loose = join(root, "loose.sb");
    writeFileSync(loose, '(version 1)\n(allow default)\n(deny file-write* (literal "/comm-probe-nonexistent"))\n');
    const r = await selfCheck(c, { root, profilePath: loose });
    expect(r.ok).toBe(false);
    for (const f of ["localhost", "사본 밖 쓰기", "HOME 읽기"]) expect(r.failures).toContain(f);
  }, 30_000);

  it("다른 runId 프로필로 돌면 자손 식별 실패", async () => {
    const a = await copy("s3"), b = await copy("s4");
    const r = await selfCheck(a, { root, profilePath: b.profilePath });
    expect(r.failures).toContain("자손 식별");
  }, 30_000);
});
