import { spawn } from "node:child_process";
import type { AgentStatus } from "../types.ts";
import { cliEnv } from "./env.ts";

export type ExecResult = { code: number | null; stdout: string; failure?: "spawn" | "timeout" };
export type Exec = (cmd: string, args: string[], timeoutMs: number) => Promise<ExecResult>;

export const CHECK_TIMEOUT_MS = 10_000;
const TIMEOUT_STATUS: AgentStatus = { state: "error", hint: "확인 시간 초과" };

/** 명령을 실행해 종료 코드와 stdout을 돌려준다. 실행 실패(미설치)·시간 초과는 failure로 구분한다. */
export const execCommand: Exec = (cmd, args, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const done = (r: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], env: cliEnv(cmd) });
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      done({ code: null, stdout, failure: "timeout" });
    }, timeoutMs);
    p.stdout.on("data", (d) => (stdout += d));
    p.on("error", () => done({ code: null, stdout, failure: "spawn" }));
    p.on("close", (code) => done({ code, stdout }));
  });

/** `--version`으로 설치를 확인한다. 문제가 있으면 상태를, 없으면 null을 돌려준다. */
async function checkInstalled(exec: Exec, cmd: string, installHint: string): Promise<AgentStatus | null> {
  const r = await exec(cmd, ["--version"], CHECK_TIMEOUT_MS);
  if (r.failure === "timeout") return TIMEOUT_STATUS;
  if (r.failure === "spawn" || r.code !== 0) return { state: "missing", hint: installHint };
  return null;
}

/** 로그인 확인: `claude auth status`는 JSON의 loggedIn으로 판정한다 (로그아웃이면 종료코드 1, 실측). */
export async function checkClaudeStatus(exec: Exec = execCommand): Promise<AgentStatus> {
  const installed = await checkInstalled(exec, "claude", "Claude Code CLI 설치 필요 — npm i -g @anthropic-ai/claude-code");
  if (installed) return installed;
  const r = await exec("claude", ["auth", "status"], CHECK_TIMEOUT_MS);
  if (r.failure === "timeout") return TIMEOUT_STATUS;
  let loggedIn: unknown;
  try {
    loggedIn = JSON.parse(r.stdout).loggedIn;
  } catch {
    loggedIn = undefined;
  }
  if (loggedIn === true) return { state: "ok" };
  if (loggedIn === false) return { state: "auth", hint: "터미널에서 claude auth login" };
  return { state: "error", hint: `로그인 상태를 알 수 없음: ${r.stdout.trim().slice(0, 200) || `종료 코드 ${r.code}`}` };
}

/** Codex 격리 플래그(codexCli.ts CODEX_ISOLATION_ARGS). 이걸 모르는 구버전은 사용자 MCP를 막을 수 없어 발언자로 쓰지 않는다 */
export const CODEX_REQUIRED_FLAG = "--ignore-user-config";

/** 로그인 확인: `codex login status`는 로그아웃이면 "Not logged in" + 종료코드 1 (실측). */
export async function checkCodexStatus(exec: Exec = execCommand): Promise<AgentStatus> {
  const installed = await checkInstalled(exec, "codex", "Codex CLI 설치 필요 — npm i -g @openai/codex");
  if (installed) return installed;
  // 버전 숫자 대신 도움말에 플래그가 있는지로 판정한다 (기능 기준)
  const help = await exec("codex", ["exec", "--help"], CHECK_TIMEOUT_MS);
  if (help.failure === "timeout") return TIMEOUT_STATUS;
  if (help.failure === "spawn" || help.code !== 0) return { state: "error", hint: "codex exec --help 실패" };
  if (!help.stdout.includes(CODEX_REQUIRED_FLAG)) return { state: "error", hint: `Codex CLI 업데이트 필요 (${CODEX_REQUIRED_FLAG} 미지원)` };
  const r = await exec("codex", ["login", "status"], CHECK_TIMEOUT_MS);
  if (r.failure === "timeout") return TIMEOUT_STATUS;
  if (r.code === 0) return { state: "ok" };
  return { state: "auth", hint: "터미널에서 codex login" };
}
