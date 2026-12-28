import { describe, expect, it } from "vitest";
import { cliEnv } from "../../server/agents/env.ts";

const src = {
  PATH: "/bin", HOME: "/Users/u", USER: "u", LANG: "ko_KR.UTF-8", LC_ALL: "C", TMPDIR: "/t", TERM: "xterm",
  HTTPS_PROXY: "http://p", no_proxy: "localhost",
  AWS_SECRET_ACCESS_KEY: "aws", GITHUB_TOKEN: "gh", COMM_PROBE_SECRET: "x", NPM_TOKEN: "n",
  ANTHROPIC_API_KEY: "a", CLAUDE_CONFIG_DIR: "/c", OPENAI_API_KEY: "o", CODEX_HOME: "/h",
};

describe("cliEnv", () => {
  it("공통 변수(경로·로캘·임시·프록시)는 남긴다", () => {
    const e = cliEnv("claude", src);
    for (const k of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TERM", "HTTPS_PROXY", "no_proxy"]) expect(e[k]).toBe(src[k as keyof typeof src]);
  });

  it("무관한 비밀값은 빼낸다", () => {
    for (const cmd of ["claude", "codex", "node"]) {
      const e = cliEnv(cmd, src);
      for (const k of ["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "COMM_PROBE_SECRET", "NPM_TOKEN"]) expect(e[k]).toBeUndefined();
    }
  });

  it("벤더 변수는 자기 CLI에만 넘긴다", () => {
    const c = cliEnv("claude", src);
    expect(c.ANTHROPIC_API_KEY).toBe("a");
    expect(c.CLAUDE_CONFIG_DIR).toBe("/c");
    expect(c.OPENAI_API_KEY).toBeUndefined();
    const x = cliEnv("/usr/local/bin/codex", src);
    expect(x.OPENAI_API_KEY).toBe("o");
    expect(x.CODEX_HOME).toBe("/h");
    expect(x.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe("cliEnv 정확한 이름만 (토론 fOqBrfRl42)", () => {
  it.each(["claude", "codex", "node"])("%s: 접두사만 같은 미등록 변수는 넘기지 않는다", (cmd) => {
    expect(cliEnv(cmd, {
      OPENAI_ADMIN_KEY: "a", CODEX_NEW_SECRET: "b", ANTHROPIC_ADMIN_KEY: "c", CLAUDE_NEW_SECRET: "d",
      CLAUDECODE: "1", CLAUDE_CODE_MESSAGING_TOKEN: "t", LC_PRIVATE_TOKEN: "e", LC_TERMINAL: "iTerm2",
    })).toEqual({});
  });

  it("로그인·접속에 쓰는 벤더 변수와 표준 로캘 변수는 넘긴다", () => {
    const c = cliEnv("claude", { ANTHROPIC_BASE_URL: "u", CLAUDE_CODE_OAUTH_TOKEN: "t", LC_CTYPE: "UTF-8" });
    expect(c).toEqual({ ANTHROPIC_BASE_URL: "u", CLAUDE_CODE_OAUTH_TOKEN: "t", LC_CTYPE: "UTF-8" });
    expect(cliEnv("codex", { OPENAI_BASE_URL: "u" })).toEqual({ OPENAI_BASE_URL: "u" });
  });

  it("인증 토큰 변수는 자기 CLI에만 넘긴다 (Codex 리뷰)", () => {
    const src = { ANTHROPIC_AUTH_TOKEN: "at", CODEX_API_KEY: "ck" };
    expect(cliEnv("claude", src)).toEqual({ ANTHROPIC_AUTH_TOKEN: "at" });
    expect(cliEnv("codex", src)).toEqual({ CODEX_API_KEY: "ck" });
    expect(cliEnv("node", src)).toEqual({});
  });
});

describe("cliEnv 프록시 인증정보", () => {
  it("사용자명·비밀번호가 든 프록시 URL은 넘기지 않는다 (모델 셸이 env를 읽을 수 있음)", () => {
    const e = cliEnv("codex", {
      HTTPS_PROXY: "http://user:pw@proxy:8080", http_proxy: "http://user@proxy:8080",
      ALL_PROXY: "socks5://u:p@h:1080", all_proxy: "user:pw@host:3128",
      HTTP_PROXY: "http://proxy:8080", NO_PROXY: "localhost,127.0.0.1",
    });
    for (const k of ["HTTPS_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) expect(e[k]).toBeUndefined();
    expect(e.HTTP_PROXY).toBe("http://proxy:8080");
    expect(e.NO_PROXY).toBe("localhost,127.0.0.1");
  });
});
