/**
 * 자손 정리 C 도우미(sbreap.c, 비공개 sandbox_check) 빌드·실행.
 * 배포: 소스만 커밋하고 첫 사용 때 <root>/bin/sbreap-<소스 해시 16자>로 빌드한다(PR2a 계획 결정). 소스가 바뀌면 이름이 바뀐다.
 * ok = 종료 코드 0만: 2(판정 불가)·3(수렴 못 함)·4(탐침 이상)는 모두 정리 실패다.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../manifest.ts";

const SOURCE = join(import.meta.dirname, "sbreap.c");
const WATCH_READY_MS = 10_000;
const REAP_MS = 60_000;

export class HelperError extends Error {}

export type ReapResult = { ok: boolean; code: number | null; events: Record<string, unknown>[] };

export interface Watcher { readonly pid: number; reap(): Promise<ReapResult> }

let clangPath: string | null | undefined;
function clang(): string | null {
  if (clangPath === undefined) {
    const r = spawnSync("/usr/bin/xcrun", ["--find", "clang"], { encoding: "utf8" });
    clangPath = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  return clangPath;
}

export const helperAvailable = (): boolean => process.platform === "darwin" && clang() !== null;

/** 도우미 바이너리 경로. 있으면 일반 파일·내 소유·0700일 때만 쓴다(테스트·다른 사용자가 바꾼 바이너리를 실행하지 않음) */
export function ensureHelper(root: string): string {
  const dir = join(root, "bin");
  const bin = join(dir, `sbreap-${sha256(readFileSync(SOURCE)).slice(0, 16)}`);
  try {
    const st = lstatSync(bin);
    if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o777) !== 0o700) throw new HelperError(`도우미 바이너리가 올바르지 않다: ${bin}`);
    return bin;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!clang()) throw new HelperError("clang이 없어 도우미를 빌드할 수 없다 (xcode-select --install)");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.sbreap-${randomBytes(6).toString("hex")}`);
  // xcrun 경유: CLT의 clang을 직접 부르면 SDK 경로(SDKROOT)를 몰라 errno.h도 못 찾는다(실측)
  const r = spawnSync("/usr/bin/xcrun", ["clang", "-O2", "-Wall", "-Wextra", "-Werror", "-o", tmp, SOURCE], { encoding: "utf8" });
  if (r.status !== 0) {
    rmSync(tmp, { force: true });
    throw new HelperError(`도우미 빌드 실패: ${r.stderr || r.error?.message}`);
  }
  chmodSync(tmp, 0o700); // clang 출력 모드는 umask를 따르므로 rename 전에 고정
  renameSync(tmp, bin);
  return bin;
}

function collect(p: ReturnType<typeof spawn>, events: Record<string, unknown>[], onLine?: (e: Record<string, unknown>) => void) {
  let buf = "";
  p.stdout!.setEncoding("utf8").on("data", (d: string) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      try {
        const e = JSON.parse(buf.slice(0, i)) as Record<string, unknown>;
        events.push(e);
        onLine?.(e);
      } catch { /* 깨진 줄: 종료 코드로만 판정 */ }
    }
  });
}

function exited(p: ReturnType<typeof spawn>, events: Record<string, unknown>[], limitMs?: number): Promise<ReapResult> {
  return new Promise((res) => {
    const t = limitMs === undefined ? undefined : setTimeout(() => { p.kill("SIGKILL"); res({ ok: false, code: null, events }); }, limitMs);
    p.once("close", (code) => { clearTimeout(t); res({ ok: code === 0, code, events }); });
    // 실행 실패(바이너리 없음 등)는 리스너가 없으면 서버가 죽는다: 정리 실패로 돌려준다
    p.once("error", () => { clearTimeout(t); res({ ok: false, code: null, events }); });
  });
}

/** 감시자: 테스트 실행 전에 띄운다. 서버가 죽으면 stdin EOF로 스스로 정리한다. detached = 테스트 그룹 kill에 같이 안 죽음 */
export function startWatcher(bin: string, homeProbe: string, sibProbe: string): Promise<Watcher> {
  const p = spawn(bin, ["watch", homeProbe, sibProbe], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
  // 감시자가 죽은 직후(exit 처리 전) 쓰면 stdin에서 EPIPE가 난다: 리스너가 없으면 서버가 죽는다(실측). 실패는 종료 코드로 판정
  p.stdin!.on("error", () => {});
  const events: Record<string, unknown>[] = [];
  const done = exited(p, events); // 상한은 reap() 쪽에서
  return new Promise((res, rej) => {
    const t = setTimeout(() => { p.kill("SIGKILL"); rej(new HelperError("감시자가 준비되지 않았다")); }, WATCH_READY_MS);
    collect(p, events, (e) => {
      if (e.event !== "ready") return;
      clearTimeout(t);
      res({
        pid: p.pid!,
        reap: () => {
          if (p.exitCode === null && p.signalCode === null) p.stdin!.end("reap\n");
          let t: NodeJS.Timeout | undefined;
          const limit = new Promise<ReapResult>((r) => { t = setTimeout(() => { p.kill("SIGKILL"); r({ ok: false, code: null, events }); }, REAP_MS); });
          return Promise.race([done, limit]).finally(() => clearTimeout(t));
        },
      });
    });
    p.once("error", (e) => { clearTimeout(t); rej(new HelperError(`감시자 실행 실패: ${e.message}`)); });
    void done.then((r) => { clearTimeout(t); rej(new HelperError(`감시자가 준비 전에 끝났다 (종료 ${r.code})`)); });
  });
}

/** 1회 정리 (재시작 정리용: 감시자가 없을 때) */
export function reapOnce(bin: string, homeProbe: string, sibProbe: string): Promise<ReapResult> {
  const p = spawn(bin, ["reap", homeProbe, sibProbe], { stdio: ["ignore", "pipe", "ignore"] });
  const events: Record<string, unknown>[] = [];
  collect(p, events);
  return exited(p, events, REAP_MS);
}
