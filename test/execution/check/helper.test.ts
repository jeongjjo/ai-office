import { spawn } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHelper, helperAvailable, HelperError, reapOnce, startWatcher } from "../../../server/execution/check/helper.ts";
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

  it("reapOnce: 도우미를 실행할 수 없으면 서버를 죽이지 않고 실패로 끝난다", async () => {
    const r = makeRun(root, "x"); runs.push(r);
    expect((await reapOnce(`${root}/bin/missing`, r.homeProbe, r.sibProbe)).ok).toBe(false);
  });

  it("reap()이 끝나면 상한 타이머가 남지 않는다", async () => {
    const r = makeRun(root, "t"); runs.push(r);
    const set = vi.spyOn(globalThis, "setTimeout"), clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      const w = await startWatcher(bin(), r.homeProbe, r.sibProbe);
      expect((await w.reap()).ok).toBe(true);
      const made = set.mock.calls.map((c, i) => [c[1], set.mock.results[i].value] as const).filter(([ms]) => ms === 60_000).map(([, h]) => h);
      expect(made.length).toBe(1);
      expect(clear.mock.calls.map((c) => c[0])).toContain(made[0]);
    } finally { set.mockRestore(); clear.mockRestore(); }
  }, 60_000);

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

  it("서버(중간 프로세스)가 SIGKILL로 죽어도 감시자가 고아를 모두 정리한다", async () => {
    const r = makeRun(root, "e"); runs.push(r);
    // 중간 프로세스가 watch를 띄우고(stdin·stdout 파이프) ready를 받은 뒤 그대로 있다 = 서버 흉내
    const mid = spawn(process.execPath, ["-e", `const p=require("child_process").spawn(process.argv[1],["watch",process.argv[2],process.argv[3]],{detached:true,stdio:["pipe","pipe","ignore"]});p.stdout.once("data",()=>process.stdout.write("ready\\n"));setInterval(()=>{},1000)`, bin(), r.homeProbe, r.sibProbe], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((res) => mid.stdout!.once("data", () => res()));
    const pids = [await orphan(r), await orphan(r), await orphan(r)];
    mid.kill("SIGKILL");
    for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((res) => setTimeout(res, 50));
    expect(pids.map(alive)).toEqual([false, false, false]);
  }, 60_000);

  it("감시자가 죽은 직후 reap()해도 EPIPE 없이 실패로 끝난다", async () => {
    const uncaught: unknown[] = [];
    const on = (e: unknown) => { uncaught.push(e); };
    process.on("uncaughtException", on);
    try {
      for (let i = 0; i < 20; i++) {
        const r = makeRun(root, `f${i}`); runs.push(r);
        const w = await startWatcher(bin(), r.homeProbe, r.sibProbe);
        process.kill(w.pid, "SIGKILL");
        await new Promise((res) => setTimeout(res, i % 10)); // 죽은 직후 ~ 수 ms (exit 처리 전 경합)
        expect((await w.reap()).ok).toBe(false);
      }
      await new Promise((res) => setTimeout(res, 100));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", on);
    }
  }, 120_000);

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
