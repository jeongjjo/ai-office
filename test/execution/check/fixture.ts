/** check 테스트 공용: 실제 runDir 모양(copy·home·짧은 tmp·프로필)과 샌드박스 안 프로세스 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkEnv } from "../../../server/execution/check/env.ts";
import { checkProfile } from "../../../server/execution/check/profile.ts";

export const darwin = process.platform === "darwin";

/** 공백 든 저장 루트(실경로: 도우미는 실경로만 받는다) */
export function makeRoot(): string {
  const r = join(realpathSync(mkdtempSync(join(tmpdir(), "chk-"))), "exec root with space");
  mkdirSync(r);
  return r;
}

export type Run = { runDir: string; copy: string; home: string; tmp: string; homeProbe: string; sibProbe: string; profilePath: string };

export function makeRun(root: string, name = "r1"): Run {
  const runDir = join(root, name);
  const copy = join(runDir, "copy"), home = join(runDir, "home");
  mkdirSync(copy, { recursive: true });
  mkdirSync(home);
  const tmp = realpathSync(mkdtempSync("/private/tmp/comm-"));
  const profilePath = join(runDir, "profile.sb");
  writeFileSync(profilePath, checkProfile({ copy, home, tmp, realHome: realpathSync(homedir()), nodePrefix: dirname(dirname(process.execPath)) }));
  return { runDir, copy, home, tmp, homeProbe: join(home, ".reap-probe"), sibProbe: join(runDir, ".reap-sibling"), profilePath };
}

export function dropRun(r: Run) {
  rmSync(r.runDir, { recursive: true, force: true });
  rmSync(r.tmp, { recursive: true, force: true });
}

/** 샌드박스 안 node -e code (detached 그룹) */
export function sandboxed(r: Run, code: string, args: string[] = []): ChildProcess {
  return spawn("/usr/bin/sandbox-exec", ["-f", r.profilePath, process.execPath, "-e", code, ...args], {
    cwd: r.copy, env: checkEnv({ home: r.home, tmp: r.tmp }), detached: true, stdio: "ignore",
  });
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** 샌드박스 안에서 detached 고아(setInterval)를 남기고 부모는 끝난다. before = 고아가 먼저 실행할 코드. 고아 pid */
export async function orphan(r: Run, before = ""): Promise<number> {
  const pidFile = join(r.copy, `pid-${Math.random().toString(36).slice(2)}`);
  const child = `${before};require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setInterval(()=>{},1000)`;
  sandboxed(r, `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(child)}],{detached:true,stdio:"ignore"}).unref()`);
  for (let i = 0; i < 200; i++) {
    if (existsSync(pidFile)) { const s = readFileSync(pidFile, "utf8"); if (s) return Number(s); }
    await sleep(25);
  }
  throw new Error("고아 pid를 못 받음");
}

export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } };

/** 샌드박스 밖 무관 프로세스 (오인 종료 확인) */
export const outsider = () => spawn("/bin/sleep", ["30"], { stdio: "ignore" });

/** zero-dep 프로젝트로 실제 VerifiedCheckCopy를 만든다. scripts = package.json scripts */
export async function checkCopy(root: string, runId: string, scripts: Record<string, string> = { test: "node -e 0" }, files: Record<string, string> = {}) {
  const { prepareCheckCopy, candidateHashOf } = await import("../../../server/execution/check/copy.ts");
  const { hashEntries } = await import("../../../server/execution/manifest.ts");
  const cand = join(root, `cand-${runId}`), source = join(root, `src-${runId}`);
  for (const d of [cand, source]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", scripts }));
    for (const [f, v] of Object.entries(files)) writeFileSync(join(d, f), v);
  }
  return prepareCheckCopy({ root, id: "e1", runId, candidateDir: cand, candidateHash: candidateHashOf(cand), source, depsHash: hashEntries([]), script: "test" });
}

/** 짧은 tmp(/private/tmp/comm-XXXXXX)를 만들 수 있는지: 테스트 실행 격리 안(사본 test)에서는 EPERM이라 사본 준비 테스트를 건너뛴다 */
export const shortTmpOk = (() => { try { rmSync(mkdtempSync("/private/tmp/comm-"), { recursive: true }); return true; } catch { return false; } })();
