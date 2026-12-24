import { spawn } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ensureHelper, helperAvailable, HelperError, startWatcher } from "../../../server/execution/check/helper.ts";
import { alive, darwin, dropRun, makeRoot, makeRun, orphan, outsider, type Run } from "./fixture.ts";

const ok = darwin && helperAvailable();
const runs: Run[] = [];
afterEach(() => { for (const r of runs.splice(0)) dropRun(r); });

describe.runIf(ok)("ensureHelper", () => {
  it("두 번째는 다시 빌드하지 않고, 모드가 바뀐 바이너리는 거부", () => {
    const root = makeRoot();
    const a = ensureHelper(root);
    const m = statSync(a).mtimeMs;
    expect(ensureHelper(root)).toBe(a);
    expect(statSync(a).mtimeMs).toBe(m);
    chmodSync(a, 0o755);
    expect(() => ensureHelper(root)).toThrow(HelperError);
  }, 60_000);
});

describe.runIf(ok)("watch", () => {
  const root = ok ? makeRoot() : "";
  const bin = () => ensureHelper(root);

  it("reap: 분리된 고아를 정리하고 밖 프로세스는 건드리지 않는다", async () => {
    const r = makeRun(root, "a"); runs.push(r);
    const w = await startWatcher(bin(), r.homeProbe, r.sibProbe);
    const out = outsider();
    const pid = await orphan(r);
    expect(alive(pid)).toBe(true);
    const res = await w.reap();
    expect(res.ok).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(alive(out.pid!)).toBe(true);
    out.kill();
  }, 60_000);

  it("stdin EOF(서버 사망)면 스스로 reap하고 종료 0", async () => {
    const r = makeRun(root, "b"); runs.push(r);
    const p = spawn(bin(), ["watch", r.homeProbe, r.sibProbe], { stdio: ["pipe", "pipe", "ignore"] });
    await new Promise<void>((res) => p.stdout!.once("data", () => res()));
    const pid = await orphan(r);
    p.stdin!.end();
    const code = await new Promise<number | null>((res) => p.once("exit", res));
    expect(code).toBe(0);
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it("reap 전에 탐침을 링크로 바꿔도 다시 만들어 정리한다", async () => {
    const r = makeRun(root, "c"); runs.push(r);
    const w = await startWatcher(bin(), r.homeProbe, r.sibProbe);
    const pid = await orphan(r, `const fs=require("fs");fs.rmSync(${JSON.stringify(r.homeProbe)});fs.symlinkSync(${JSON.stringify(r.sibProbe)},${JSON.stringify(r.homeProbe)})`);
    const res = await w.reap();
    expect(res.ok).toBe(true);
    expect(alive(pid)).toBe(false);
  }, 60_000);

  it("reap 중 계속 바꾸면 탐침 이상(4)이거나 그 전에 전부 정리", async () => {
    const r = makeRun(root, "d"); runs.push(r);
    const w = await startWatcher(bin(), r.homeProbe, r.sibProbe);
    const h = JSON.stringify(r.homeProbe), s = JSON.stringify(r.sibProbe);
    const pid = await orphan(r, `const fs=require("fs");setInterval(()=>{try{fs.rmSync(${h},{force:true});fs.symlinkSync(${s},${h})}catch{}},0)`);
    const res = await w.reap();
    try {
      expect(res.code === 4 || (res.ok && !alive(pid))).toBe(true);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* 이미 정리됨 */ }
    }
  }, 60_000);
});
