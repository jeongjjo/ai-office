import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeCheckRun } from "../../../server/execution/check/copy.ts";
import { helperAvailable } from "../../../server/execution/check/helper.ts";
import { runCheck, TAIL_BYTES } from "../../../server/execution/check/run.ts";
import { alive, checkCopy, darwin, makeRoot, outsider, shortTmpOk } from "./fixture.ts";

const ok = darwin && helperAvailable() && shortTmpOk;
const ORPHAN = `const cp=require("child_process"),fs=require("fs");
cp.spawn(process.execPath,["-e","require('fs').writeFileSync('orphan.pid',String(process.pid));setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"}).unref();
const t=setInterval(()=>{if(fs.existsSync("orphan.pid")&&fs.readFileSync("orphan.pid","utf8")){clearInterval(t)}},10);`;

describe.runIf(ok)("runCheck", () => {
  const root = ok ? makeRoot() : "";
  const made: string[] = [];
  afterAll(() => { for (const r of made) try { removeCheckRun(root, "e1", r); } catch { /* 표시 없음 */ } });
  let n = 0;
  async function run(test: string, o: { limits?: { timeoutMs: number; outputBytes: number }; abortMs?: number; files?: Record<string, string>; npmCli?: string } = {}) {
    const runId = `k${n++}`; made.push(runId);
    const copy = await checkCopy(root, runId, { test }, o.files);
    const out = outsider();
    const ac = new AbortController();
    if (o.abortMs !== undefined) setTimeout(() => ac.abort(), o.abortMs);
    const logPath = join(root, `${runId}.log`);
    const r = await runCheck({ copy, root, logPath, signal: ac.signal, limits: o.limits, npmCli: o.npmCli });
    expect(alive(out.pid!)).toBe(true); // 오인 종료 없음
    out.kill();
    return { r, copy, logPath };
  }

  it("passed: 출력 tail·로그 크기", async () => {
    const { r, logPath } = await run(`node -e "console.log('hello')"`);
    expect(r.outcome).toBe("passed");
    expect(r.exitCode).toBe(0);
    expect(r.tail).toContain("hello");
    expect(statSync(logPath).size).toBe(r.outputBytes);
    expect(r.cleanup.ok).toBe(true);
  }, 60_000);

  it("failed: 종료 코드 그대로", async () => {
    const { r } = await run(`node -e "process.exit(3)"`);
    expect(r.outcome).toBe("failed");
    expect(r.exitCode).toBe(3);
  }, 60_000);

  it("failed: 사본 밖 쓰기 정책 차단", async () => {
    const { r } = await run(`node -e "require('fs').writeFileSync('/private/tmp/comm-escape-'+process.pid,'x')"`);
    expect(r.outcome).toBe("failed");
    expect(r.tail).toContain("EPERM");
  }, 60_000);

  it("timeout", async () => {
    const { r } = await run(`node -e "setInterval(()=>{},1000)"`, { limits: { timeoutMs: 1500, outputBytes: 1 << 20 } });
    expect(r.outcome).toBe("timeout");
    expect(r.cleanup.ok).toBe(true);
  }, 60_000);

  it("output_limit: 한도까지만 기록", async () => {
    const { r, logPath } = await run("yes", { limits: { timeoutMs: 30_000, outputBytes: 10_000 } });
    expect(r.outcome).toBe("output_limit");
    expect(r.truncated).toBe(true);
    expect(statSync(logPath).size).toBeLessThanOrEqual(10_000);
    expect(r.cleanup.ok).toBe(true);
  }, 60_000);

  it("stopped", async () => {
    const { r } = await run(`node -e "setInterval(()=>{},1000)"`, { abortMs: 1500 });
    expect(r.outcome).toBe("stopped");
    expect(r.cleanup.ok).toBe(true);
  }, 60_000);

  it("감시자 준비 중에 들어온 중지도 stopped", async () => {
    const runId = `k${n++}`; made.push(runId);
    const copy = await checkCopy(root, runId, { test: `node -e "setInterval(()=>{},1000)"` });
    const ac = new AbortController();
    const p = runCheck({ copy, root, logPath: join(root, `${runId}.log`), signal: ac.signal, limits: { timeoutMs: 20_000, outputBytes: 1 << 20 } });
    ac.abort(); // runCheck는 이미 aborted 확인을 지나 감시자를 기다리는 중
    const r = await p;
    expect(r.outcome).toBe("stopped");
    expect(r.durationMs).toBeLessThan(15_000);
    // 테스트 프로세스를 아예 띄우지 않는다 (띄웠다 죽이면 SIGKILL 종료가 남는다)
    expect(r.signal).toBeUndefined();
    expect(r.exitCode).toBeUndefined();
    expect(r.cleanup.ok).toBe(true);
  }, 60_000);

  it("signaled: npm이 신호로 죽음", async () => {
    const { r } = await run("kill -9 $PPID");
    expect(r.outcome).toBe("signaled");
    expect(r.signal).toBe("SIGKILL");
  }, 60_000);

  it("unavailable: npm이 없음", async () => {
    const { r } = await run(`node -e 0`, { npmCli: "/nonexistent/npm-cli.js" });
    expect(r.outcome).toBe("unavailable");
  }, 60_000);

  it("분리된 자손까지 정리", async () => {
    const { r, copy } = await run("node o.js", { files: { "o.js": ORPHAN } });
    expect(r.outcome).toBe("passed");
    const f = join(copy.copy, "orphan.pid");
    expect(existsSync(f)).toBe(true);
    expect(alive(Number(readFileSync(f, "utf8")))).toBe(false);
    expect(r.cleanup.ok).toBe(true);
  }, 60_000);

  it("같은 사본은 한 번만 실행 (M7)", async () => {
    const { copy } = await run(`node -e "0"`);
    await expect(runCheck({ copy, root, logPath: join(root, "again.log") })).rejects.toThrow(/이미 실행한 사본/);
  });
  it("tail은 마지막 32KB", async () => {
    const { r } = await run(`node -e "process.stdout.write('a'.repeat(40000)+'END')"`);
    expect(Buffer.byteLength(r.tail)).toBeLessThanOrEqual(TAIL_BYTES);
    expect(r.tail.endsWith("END")).toBe(true);
    expect(r.outputBytes).toBeGreaterThan(40000);
  }, 60_000);
});
