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
