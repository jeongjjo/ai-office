import { describe, expect, it } from "vitest";
import { checkClaudeStatus, checkCodexStatus, type Exec, type ExecResult } from "../../server/agents/status.ts";

/** 명령(인자 포함)별 결과를 돌려주는 가짜 exec. 호출 기록을 남긴다. */
function fakeExec(results: Record<string, ExecResult>) {
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    calls.push(key);
    return results[key] ?? { code: 0, stdout: "" };
  };
  return { exec, calls };
}

describe("checkClaudeStatus", () => {
  it("설치 안 됨 → missing + 설치 안내", async () => {
    const { exec } = fakeExec({ "claude --version": { code: null, stdout: "", failure: "spawn" } });
    const s = await checkClaudeStatus(exec);
    expect(s.state).toBe("missing");
    expect(s.state !== "ok" && s.hint).toContain("npm i -g @anthropic-ai/claude-code");
  });

  it("loggedIn true → ok, 호출 인자 확인", async () => {
    const { exec, calls } = fakeExec({ "claude auth status": { code: 0, stdout: '{"loggedIn":true}' } });
    expect(await checkClaudeStatus(exec)).toEqual({ state: "ok" });
    expect(calls).toEqual(["claude --version", "claude auth status"]);
  });

  it("loggedIn false(종료코드 1) → auth", async () => {
    const { exec } = fakeExec({ "claude auth status": { code: 1, stdout: '{"loggedIn":false}' } });
    expect(await checkClaudeStatus(exec)).toEqual({ state: "auth", hint: "터미널에서 claude auth login" });
  });

  it("JSON이 아니고 종료코드 ≠ 0 → error + 출력 일부", async () => {
    const { exec } = fakeExec({ "claude auth status": { code: 2, stdout: "boom" } });
    const s = await checkClaudeStatus(exec);
    expect(s.state).toBe("error");
    expect(s.state !== "ok" && s.hint).toContain("boom");
  });

  it("시간 초과 → error", async () => {
    const { exec } = fakeExec({ "claude auth status": { code: null, stdout: "", failure: "timeout" } });
    expect(await checkClaudeStatus(exec)).toEqual({ state: "error", hint: "확인 시간 초과" });
  });
});

describe("checkCodexStatus", () => {
  it("설치 안 됨 → missing + 설치 안내", async () => {
    const { exec } = fakeExec({ "codex --version": { code: null, stdout: "", failure: "spawn" } });
    const s = await checkCodexStatus(exec);
    expect(s.state).toBe("missing");
    expect(s.state !== "ok" && s.hint).toContain("npm i -g @openai/codex");
  });

  it("login status 0 → ok, 호출 인자 확인", async () => {
    const { exec, calls } = fakeExec({ "codex login status": { code: 0, stdout: "Logged in using ChatGPT" } });
    expect(await checkCodexStatus(exec)).toEqual({ state: "ok" });
    expect(calls).toEqual(["codex --version", "codex login status"]);
  });

  it("Not logged in(종료코드 1) → auth", async () => {
    const { exec } = fakeExec({ "codex login status": { code: 1, stdout: "Not logged in" } });
    expect(await checkCodexStatus(exec)).toEqual({ state: "auth", hint: "터미널에서 codex login" });
  });

  it("--version 시간 초과 → error", async () => {
    const { exec } = fakeExec({ "codex --version": { code: null, stdout: "", failure: "timeout" } });
    expect(await checkCodexStatus(exec)).toEqual({ state: "error", hint: "확인 시간 초과" });
  });
});
