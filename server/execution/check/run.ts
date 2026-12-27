/**
 * 격리 테스트 실행 (P3 PR2a): sandbox-exec 프로필 안에서 루트 npm 스크립트 하나를 서버가 돌린다. AI가 돌리지 않는다.
 * 순서: 감시자(도우미 watch) → sandbox-exec node npm-cli.js run <script> (detached 그룹) → 종료·한도·중지 → 그룹 SIGKILL → 감시자 reap.
 * 서버가 죽으면 감시자가 stdin EOF를 보고 스스로 정리한다. 감시자까지 죽으면 재시작 정리(stale.ts)가 맡는다.
 * cleanup.ok === false면 outcome이 passed여도 호출자는 통과로 치지 않는다(자리·사본 유지, 재실행 거부 — PR2b).
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { PolicyError } from "../policy.ts";
import { consumeCheckCopy, type VerifiedCheckCopy } from "./copy.ts";
import { checkEnv } from "./env.ts";
import { ensureHelper, startWatcher, type ReapResult, type Watcher } from "./helper.ts";

export type CheckOutcome = "passed" | "failed" | "timeout" | "output_limit" | "unavailable" | "stopped" | "interrupted" | "signaled";
export interface CheckLimits { timeoutMs: number; outputBytes: number }
export const DEFAULT_LIMITS: CheckLimits = { timeoutMs: 300_000, outputBytes: 1 << 20 };
export const TAIL_BYTES = 32 * 1024;

export interface CheckResult {
  outcome: CheckOutcome;
  exitCode?: number;
  signal?: string;
  durationMs: number;
  outputBytes: number;
  truncated: boolean;
  tail: string;
  detail?: string; // unavailable 사유
  cleanup: ReapResult & { groupKilled: boolean };
}

/** 이 Node와 같이 설치된 npm (nvm·공식 설치 모두 <prefix>/lib/node_modules/npm) */
export const npmCliPath = (): string => join(dirname(dirname(process.execPath)), "lib", "node_modules", "npm", "bin", "npm-cli.js");

/** 로그 끝 n바이트 (앞에서 잘린 UTF-8 이어지는 바이트는 버림) */
function tailOf(fd: number, n: number): string {
  const size = fstatSync(fd).size;
  const len = Math.min(size, n);
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, size - len);
  let i = 0;
  if (size > len) while (i < buf.length && (buf[i]! & 0xc0) === 0x80) i++;
  return buf.subarray(i).toString("utf8");
}

export function readLogTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try { return tailOf(fd, bytes); } finally { closeSync(fd); }
}

const NO_CLEANUP: CheckResult["cleanup"] = { ok: true, code: null, events: [], groupKilled: true };

/** npmCli: 테스트용 (npm이 없는 환경 재현) */
export async function runCheck(a: { copy: VerifiedCheckCopy; root: string; logPath: string; signal?: AbortSignal; limits?: CheckLimits; npmCli?: string }): Promise<CheckResult> {
  if (!consumeCheckCopy(a.copy)) throw new PolicyError("검증된 테스트 사본이 아니거나 이미 실행한 사본이다");
  const { copy } = a;
  const limits = a.limits ?? DEFAULT_LIMITS;
  const started = Date.now();
  const npmCli = a.npmCli ?? npmCliPath();
  const fd = openSync(a.logPath, "wx+"); // 끝에 tail을 같은 핸들로 읽는다
  const unavailable = (detail: string, cleanup = NO_CLEANUP): CheckResult => ({ outcome: "unavailable", detail, durationMs: Date.now() - started, outputBytes: 0, truncated: false, tail: "", cleanup });
  try {
    if (!existsSync(npmCli)) return unavailable(`npm을 찾을 수 없다: ${npmCli}`);
    if (a.signal?.aborted) return { ...unavailable("시작 전에 중지됨"), outcome: "stopped" };
    let watcher: Watcher;
    try {
      watcher = await startWatcher(ensureHelper(a.root), copy.homeProbe, copy.sibProbe);
    } catch (e) {
      return unavailable(`자손 정리 도우미: ${(e as Error).message}`);
    }
    // 감시자를 기다리는 동안 들어온 중지: 테스트 프로세스를 띄우지 않는다(띄운 뒤 죽이면 그 사이 테스트 코드가 돌 수 있다)
    if (a.signal?.aborted) return { ...unavailable("시작 전에 중지됨", { ...(await watcher.reap()), groupKilled: true }), outcome: "stopped" };

    const child = spawn("/usr/bin/sandbox-exec", ["-f", copy.profilePath, process.execPath, npmCli, "run", copy.script], {
      cwd: copy.copy, env: checkEnv({ home: copy.home, tmp: copy.tmp }), detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let reason: "timeout" | "output_limit" | "stopped" | "log_failed" | undefined;
    let logError: Error | undefined;
    let bytes = 0, truncated = false;
    const killGroup = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* 이미 끝남 */ } };
    const stop = (r: NonNullable<typeof reason>) => { reason ??= r; killGroup(); };
    // 콜백 예외는 runCheck의 try로 안 잡혀 서버가 죽는다 → 쓰기 실패는 여기서 잡아 실행을 멈추고 unavailable로
    const onData = (d: Buffer) => {
      if (truncated || logError) return;
      const room = limits.outputBytes - bytes;
      const part = d.length > room ? d.subarray(0, room) : d;
      try {
        for (let off = 0; off < part.length; ) off += writeSync(fd, part, off, part.length - off);
      } catch (e) {
        logError = e as Error;
        stop("log_failed");
        return;
      }
      bytes += part.length;
      if (d.length > room) { truncated = true; stop("output_limit"); }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    const timer = setTimeout(() => stop("timeout"), limits.timeoutMs);
    const onAbort = () => stop("stopped");
    a.signal?.addEventListener("abort", onAbort, { once: true });

    // close가 아니라 exit: 분리된 자손이 stdout을 물고 있으면 close는 오지 않는다
    const end = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((res) => {
      child.once("exit", (code, signal) => res({ code, signal }));
      child.once("error", (error) => res({ code: null, signal: null, error }));
    });
    clearTimeout(timer);
    a.signal?.removeEventListener("abort", onAbort);

    let groupKilled = true;
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (e) { groupKilled = (e as NodeJS.ErrnoException).code === "ESRCH"; }
    }
    const reaped = await watcher.reap();
    // 자손이 다 죽으면 파이프가 닫힌다: 남은 출력을 마저 받고(상한 2초) 닫는다
    await new Promise<void>((res) => { const t = setTimeout(res, 2000); child.once("close", () => { clearTimeout(t); res(); }); if (child.stdout!.closed && child.stderr!.closed) res(); });
    child.stdout!.destroy();
    child.stderr!.destroy();
    const cleanup = { ...reaped, groupKilled };
    if (end.error) return unavailable(`실행 실패: ${end.error.message}`, cleanup);
    if (logError) return { ...unavailable(`로그 기록 실패: ${logError.message}`, cleanup), outputBytes: bytes };

    const outcome: CheckOutcome = (reason === "log_failed" ? undefined : reason) ?? (end.signal ? "signaled" : end.code === 0 ? "passed" : "failed");
    return {
      outcome,
      ...(end.code !== null ? { exitCode: end.code } : {}),
      ...(end.signal ? { signal: end.signal } : {}),
      durationMs: Date.now() - started,
      outputBytes: bytes,
      truncated,
      tail: tailOf(fd, TAIL_BYTES),
      cleanup,
    };
  } finally {
    closeSync(fd);
  }
}
