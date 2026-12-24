import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeCheckRun } from "../../../server/execution/check/copy.ts";
import { helperAvailable } from "../../../server/execution/check/helper.ts";
import { reapStaleChecks } from "../../../server/execution/check/stale.ts";
import { alive, checkCopy, darwin, makeRoot, orphan, shortTmpOk } from "./fixture.ts";

const ok = darwin && helperAvailable() && shortTmpOk;

describe.runIf(ok)("reapStaleChecks", () => {
  it("감시자 없이 남은 자손을 정리하고 사본·tmp를 지운다", async () => {
    const root = makeRoot();
    const c = await checkCopy(root, "z1");
    const pid = await orphan(c);
    expect(await reapStaleChecks(root)).toEqual([{ id: "e1", runId: "z1", cleaned: true }]);
    expect(alive(pid)).toBe(false);
    expect(existsSync(c.runDir)).toBe(false);
    expect(existsSync(c.tmp)).toBe(false);
  }, 60_000);

  it("테스트가 HOME을 지워도 자손을 정리한다", async () => {
    const root = makeRoot();
    const c = await checkCopy(root, "z3");
    const pid = await orphan(c, `require("fs").rmSync(process.env.HOME,{recursive:true,force:true})`);
    expect(existsSync(c.home)).toBe(false);
    expect(await reapStaleChecks(root)).toEqual([{ id: "e1", runId: "z3", cleaned: true }]);
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it("테스트가 HOME을 링크로 바꿔도 자손을 정리한다", async () => {
    const root = makeRoot();
    const c = await checkCopy(root, "z4");
    const pid = await orphan(c, `const f=require("fs");f.rmSync(process.env.HOME,{recursive:true,force:true});f.symlinkSync(process.env.TMPDIR,process.env.HOME)`);
    expect(lstatSync(c.home).isSymbolicLink()).toBe(true);
    expect(await reapStaleChecks(root)).toEqual([{ id: "e1", runId: "z4", cleaned: true }]);
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it("skipIds(삭제 대기)는 건드리지 않는다", async () => {
    const root = makeRoot();
    const c = await checkCopy(root, "z2");
    const pid = await orphan(c);
    const r = await reapStaleChecks(root, { skipIds: new Set(["e1"]) });
    expect(r).toEqual([{ id: "e1", runId: "z2", cleaned: false, reason: "삭제 대기 세션" }]);
    expect(alive(pid)).toBe(true);
    expect(existsSync(c.runDir)).toBe(true);
    process.kill(pid, "SIGKILL");
    removeCheckRun(root, "e1", "z2");
  }, 60_000);

  it("폴더 목록을 못 읽으면 빈 결과가 아니라 실패로 알린다", async () => {
    const root = makeRoot();
    const c = await checkCopy(root, "z5");
    const ids = join(root, "checks"), runs = join(ids, "e1");
    try {
      chmodSync(runs, 0);
      expect(await reapStaleChecks(root)).toEqual([expect.objectContaining({ id: "e1", cleaned: false })]);
      chmodSync(runs, 0o700); chmodSync(ids, 0);
      expect(await reapStaleChecks(root)).toEqual([expect.objectContaining({ cleaned: false })]);
    } finally { chmodSync(ids, 0o700); chmodSync(runs, 0o700); }
    expect(existsSync(c.runDir)).toBe(true);
    removeCheckRun(root, "e1", "z5");
  }, 60_000);

  it("소유 표시 없는 폴더는 남긴다", async () => {
    const root = makeRoot();
    const d = join(root, "checks", "e9", "x1");
    mkdirSync(d, { recursive: true });
    const r = await reapStaleChecks(root);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ id: "e9", runId: "x1", cleaned: false });
    expect(existsSync(d)).toBe(true);
  }, 60_000);
});
