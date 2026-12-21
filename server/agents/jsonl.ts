import { spawn } from "node:child_process";
import { cliEnv } from "./env.ts";

export interface JsonlRunResult {
  exitCode: number | null;
  stderr: string;
  aborted: boolean;
}

const STDERR_LIMIT = 8 * 1024;
const KILL_GRACE_MS = 3000;

/**
 * CLI를 셸 없이 실행하고 stdout을 JSONL로 파싱해 흘려보낸다.
 * 청크 경계에서 잘린 줄은 이어붙이고, JSON이 아닌 줄(배너·경고)은 무시한다.
 */
export function spawnJsonl(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; stdin?: string; env?: NodeJS.ProcessEnv },
): { lines: AsyncIterable<unknown>; done: Promise<JsonlRunResult>; terminate: () => void } {
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    shell: false,
    // 환경변수는 허용 목록만 넘긴다 (서버의 토큰·키가 CLI 셸에 보이지 않게)
    env: opts.env ?? cliEnv(cmd),
    // 자식을 새 프로세스 그룹으로 띄워, 종료 시 손자 프로세스(셸 명령 등)까지 그룹째 죽인다
    detached: true,
    stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });

  let aborted = false;
  let stderr = "";
  let spawnError: Error | null = null;
  let killTimer: NodeJS.Timeout | undefined;

  let exited = false;
  child.on("exit", () => (exited = true));
  const killGroup = (sig: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {
      child.kill(sig);
    }
  };
  const terminate = () => {
    if (killTimer) return;
    killGroup("SIGTERM");
    killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
  };
  const onAbort = () => {
    aborted = true;
    terminate();
  };
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener("abort", onAbort, { once: true });

  if (opts.stdin !== undefined && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(opts.stdin);
  }

  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (d: string) => {
    if (stderr.length < STDERR_LIMIT) stderr = (stderr + d).slice(0, STDERR_LIMIT);
  });

  const done = new Promise<JsonlRunResult>((resolve) => {
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (code) => {
      opts.signal.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      if (spawnError && !stderr) stderr = spawnError.message;
      resolve({ exitCode: code, stderr, aborted });
    });
  });

  async function* lines(): AsyncIterable<unknown> {
    let buf = "";
    let drained = false;
    child.stdout!.setEncoding("utf8");
    try {
      for await (const chunk of child.stdout! as AsyncIterable<string>) {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          const parsed = parseLine(line);
          if (parsed !== undefined) yield parsed;
        }
      }
      const parsed = parseLine(buf.trim());
      if (parsed !== undefined) yield parsed;
      drained = true;
    } finally {
      // 소비자가 중간에 멈췄는데(final/error 후 return) 프로세스가 남아 있으면 정리한다
      if (!drained && !exited) terminate();
    }
  }

  return { lines: lines(), done, terminate };
}

function parseLine(line: string): unknown {
  if (!line) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
