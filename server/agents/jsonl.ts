import { spawn } from "node:child_process";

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
  opts: { cwd: string; signal: AbortSignal; stdin?: string },
): { lines: AsyncIterable<unknown>; done: Promise<JsonlRunResult> } {
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    shell: false,
    stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });

  let aborted = false;
  let stderr = "";
  let spawnError: Error | null = null;
  let killTimer: NodeJS.Timeout | undefined;

  const onAbort = () => {
    aborted = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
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
    child.stdout!.setEncoding("utf8");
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
  }

  return { lines: lines(), done };
}

function parseLine(line: string): unknown {
  if (!line) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
