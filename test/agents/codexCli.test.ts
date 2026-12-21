import { describe, expect, it } from "vitest";
import { CODEX_ISOLATION_ARGS, CODEX_WRITE_CONFIG, buildCodexArgs, codexReadLimitArgs, codexCwd, codexPrompt, createCodexMapper, preferLastError } from "../../server/agents/codexCli.ts";
import { CODEX_REQUIRED_FLAG } from "../../server/agents/status.ts";
import { loadFixture } from "../helpers/fixtures.ts";
import type { AgentEvent } from "../../server/types.ts";

const base = { prompt: "주제", systemPrompt: "SYS", mode: "discuss" as const, cwd: "/tmp/ws" };
const replay = (name: string): AgentEvent[] => {
  const map = createCodexMapper();
  return loadFixture(name).flatMap((l) => map(l));
};

describe("buildCodexArgs", () => {
  it("프롬프트는 인자 대신 '-'(stdin), stdin 내용은 시스템 프롬프트를 앞에 붙인 원문", () => {
    const prompt = "따옴표\" '와'\n개행 $(rm -rf /) " + "가".repeat(5000);
    const args = buildCodexArgs({ ...base, prompt });
    expect(args.at(-1)).toBe("-");
    expect(args.some((a) => a.includes("가가가"))).toBe(false);
    expect(codexPrompt({ ...base, prompt })).toBe("SYS\n\n---\n\n" + prompt);
  });

  it("exec --json, 웹 검색, read-only 샌드박스, git 체크 생략", () => {
    const args = buildCodexArgs(base);
    expect(args[0]).toBe("exec");
    expect(args).toContain("--json");
    expect(args.join(" ")).toContain('-c web_search="live"');
    expect(args.join(" ")).toContain('-c sandbox_mode="read-only"');
    expect(args).toContain("--skip-git-repo-check");
  });

  it("resumeId가 있으면 exec resume <id> <prompt> 형태", () => {
    const args = buildCodexArgs({ ...base, resumeId: "tid" });
    expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(args.slice(-2)).toEqual(["tid", "-"]);
  });

  it("참고 폴더가 없으면 셸 도구를 끈다 (신규·resume 모두)", () => {
    for (const args of [buildCodexArgs(base), buildCodexArgs({ ...base, resumeId: "tid" })]) {
      expect(args.join(" ")).toContain("--disable shell_tool");
      expect(args.join(" ")).toContain("--disable unified_exec");
      expect(args.at(-1)).toBe("-");
    }
  });

  it("참고 폴더가 있으면 셸을 켜 둔다 (Codex는 셸로만 파일을 읽는다, 쓰기는 read-only 샌드박스가 막음)", () => {
    const args = buildCodexArgs({ ...base, referenceDir: "/repo" });
    expect(args.join(" ")).not.toContain("--disable shell_tool");
    expect(args.join(" ")).toContain('-c sandbox_mode="read-only"');
  });

  it("model이 있으면 -m을 붙인다", () => {
    const args = buildCodexArgs(base, "gpt-x");
    expect(args.slice(args.indexOf("-m"), args.indexOf("-m") + 2)).toEqual(["-m", "gpt-x"]);
  });
});

describe("buildCodexArgs 격리", () => {
  it("모든 경로(토론·참고 폴더·구현자 × 새 턴·resume)에 격리 플래그", () => {
    const cases: Array<typeof base & { resumeId?: string; referenceDir?: string; writable?: boolean }> = [
      base, { ...base, resumeId: "tid" },
      { ...base, referenceDir: "/repo" }, { ...base, referenceDir: "/repo", resumeId: "tid" },
      { ...base, writable: true }, { ...base, writable: true, resumeId: "tid" },
    ];
    for (const c of cases) {
      const args = buildCodexArgs(c);
      expect(args.join(" ")).toContain(CODEX_ISOLATION_ARGS.join(" "));
      expect(args.at(-1)).toBe("-");
      if (c.resumeId) expect(args.slice(-2)).toEqual(["tid", "-"]);
    }
  });

  it("격리 플래그는 이미지 도구(view_image·image_generation)를 끈다 (view_image는 샌드박스 밖에서 파일을 읽음, 실측)", () => {
    expect(CODEX_ISOLATION_ARGS.join(" ")).toContain("--disable view_image");
    expect(CODEX_ISOLATION_ARGS.join(" ")).toContain("--disable image_generation");
  });

  it("상태 확인이 보는 플래그는 격리 플래그에 들어 있다", () => {
    expect(CODEX_ISOLATION_ARGS).toContain(CODEX_REQUIRED_FLAG);
  });
});

describe("createCodexMapper", () => {
  it("codex-first: 텍스트 델타 후 비어있지 않은 final + thread_id", () => {
    const tid = loadFixture("codex-first")[0].thread_id;
    const evs = replay("codex-first");
    expect(evs[0]).toEqual({ type: "status", state: "thinking" });
    expect(evs.some((e) => e.type === "text_delta")).toBe(true);
    const last = evs.at(-1)!;
    expect(last.type === "final" && last.text.trim().length > 0).toBe(true);
    expect(last.type === "final" && last.resumeId).toBe(tid);
  });

  it("codex-websearch: 웹 검색 상태를 내고, final은 마지막 agent_message", () => {
    const lines = loadFixture("codex-websearch");
    const msgs = lines.filter((o) => o.item?.type === "agent_message").map((o) => o.item.text);
    const evs = replay("codex-websearch");
    expect(evs.some((e) => e.type === "status" && e.state === "tool" && e.detail === "웹 검색")).toBe(true);
    const last = evs.at(-1)!;
    expect(last.type === "final" && last.text).toBe(msgs.at(-1));
  });

  it("turn.failed는 error로 매핑한다", () => {
    expect(createCodexMapper()({ type: "turn.failed", error: { message: "limit" } })).toEqual([{ type: "error", message: "limit" }]);
  });

  it("error 이벤트(재연결 등)는 턴을 끝내지 않는다: 상태로 보이고 이후 turn.completed면 정상 final", () => {
    const map = createCodexMapper();
    const evs = [
      { type: "thread.started", thread_id: "t1" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 1/5 (stream disconnected)" },
      { type: "item.completed", item: { type: "agent_message", text: "답" } },
      { type: "turn.completed" },
    ].flatMap((l) => map(l));
    expect(evs.some((e) => e.type === "error")).toBe(false);
    expect(evs).toContainEqual({ type: "status", state: "tool", detail: "연결 재시도 중" });
    expect(evs.at(-1)).toEqual({ type: "final", text: "답", resumeId: "t1" });
    expect(map.lastError()).toBe("Reconnecting... 1/5 (stream disconnected)");
  });

  it("final 없이 끝나면 프로세스 종료 오류 대신 마지막 error 메시지로 실패", async () => {
    async function* src(): AsyncIterable<AgentEvent> {
      yield { type: "status", state: "thinking" };
      yield { type: "error", message: "codex 종료 코드 1: " };
    }
    const out: AgentEvent[] = [];
    for await (const e of preferLastError(src(), () => "usage limit reached")) out.push(e);
    expect(out.at(-1)).toEqual({ type: "error", message: "usage limit reached" });
  });

  it("turn.failed 메시지와 중단 오류는 바꾸지 않는다", async () => {
    async function* src(): AsyncIterable<AgentEvent> {
      yield { type: "error", message: "limit" };
      yield { type: "error", message: "중단됨" };
    }
    const out: AgentEvent[] = [];
    for await (const e of preferLastError(src(), () => "Reconnecting... 1/5")) out.push(e);
    expect(out).toEqual([{ type: "error", message: "limit" }, { type: "error", message: "중단됨" }]);
  });

  it("agent_message 없이 turn.completed면 빈 final (오케스트레이터가 빈 응답 처리)", () => {
    const m = createCodexMapper();
    m({ type: "thread.started", thread_id: "t" });
    expect(m({ type: "turn.completed" })).toEqual([{ type: "final", text: "", resumeId: "t" }]);
  });

describe("codexCwd", () => {
  it("참고 폴더가 있으면 그 폴더에서, 없으면 작업 폴더에서 실행", () => {
    expect(codexCwd({ cwd: "/ws", referenceDir: "/repo" })).toBe("/repo");
    expect(codexCwd({ cwd: "/ws" })).toBe("/ws");
  });
});
});

describe("buildCodexArgs 구현자", () => {
  const must = [
    '-c sandbox_mode="workspace-write"',
    "-c sandbox_workspace_write.network_access=false",
    "-c sandbox_workspace_write.exclude_slash_tmp=true",
    "-c sandbox_workspace_write.exclude_tmpdir_env_var=true",
    '-c web_search="disabled"',
  ];
  for (const [name, extra] of [["신규", {}], ["resume", { resumeId: "th-1" }]] as const) {
    it(`${name}: workspace-write·tmp 제외·네트워크 차단, 셸은 켬`, () => {
      const joined = buildCodexArgs({ ...base, ...extra, writable: true }).join(" ");
      for (const m of must) expect(joined).toContain(m);
      expect(joined).not.toContain("read-only");
      expect(joined).not.toContain("--disable shell_tool");
      expect(joined).not.toContain('web_search="live"');
    });
  }

  it("구현자는 참고 폴더가 있어도 복사본(cwd)에서 돈다", () => {
    expect(codexCwd({ cwd: "/w", referenceDir: "/r", writable: true })).toBe("/w");
    expect(codexCwd({ cwd: "/w", referenceDir: "/r" })).toBe("/r");
  });

  it("CODEX_WRITE_CONFIG는 -c 쌍 목록이고 구현자 인자에 그대로 들어간다", () => {
    expect(CODEX_WRITE_CONFIG.length % 2).toBe(0);
    for (let i = 0; i < CODEX_WRITE_CONFIG.length; i += 2) expect(CODEX_WRITE_CONFIG[i]).toBe("-c");
    expect(buildCodexArgs({ ...base, writable: true }).join(" ")).toContain(CODEX_WRITE_CONFIG.join(" "));
  });
});

describe("createCodexMapper MCP 감시", () => {
  const mcpItem = { type: "mcp_tool_call", server: "node_repl", tool: "js" };
  it("item.started mcp_tool_call → error", () => {
    expect(createCodexMapper()({ type: "item.started", item: mcpItem })).toEqual([{ type: "error", message: "MCP 도구 호출 차단: node_repl.js", fatal: true }]);
  });
  it("item.completed만 와도 error", () => {
    expect(createCodexMapper()({ type: "item.completed", item: mcpItem })).toEqual([{ type: "error", message: "MCP 도구 호출 차단: node_repl.js", fatal: true }]);
  });
  it("서버·도구 이름이 없으면 ?", () => {
    expect(createCodexMapper()({ type: "item.started", item: { type: "mcp_tool_call" } })).toEqual([{ type: "error", message: "MCP 도구 호출 차단: ?.?", fatal: true }]);
  });
  it("다른 항목은 그대로", () => {
    expect(createCodexMapper()({ type: "item.started", item: { type: "command_execution" } })).toEqual([{ type: "status", state: "tool", detail: "명령 실행" }]);
  });
});

describe("참고 폴더 읽기 제한 (권한 프로필, 실측 0.169)", () => {
  const HOME = "/Users/u";
  it("홈은 막고 참고 폴더만 읽기 허용", () => {
    const args = codexReadLimitArgs("/Users/u/proj", HOME);
    expect(args).toEqual([
      "-c", 'default_permissions="comm_read"',
      "-c", 'permissions.comm_read.extends=":read-only"',
      "-c", 'permissions.comm_read.filesystem={"/Users/u"="none", "/Users/u/proj"="read"}',
    ]);
  });

  it("경로의 따옴표·역슬래시는 TOML 문자열로 이스케이프", () => {
    const args = codexReadLimitArgs('/Users/u/a"b\\c', HOME);
    expect(args.at(-1)).toBe('permissions.comm_read.filesystem={"/Users/u"="none", "/Users/u/a\\"b\\\\c"="read"}');
  });

  it("참고 폴더가 홈 밖이면 홈만 막는다", () => {
    expect(codexReadLimitArgs("/Volumes/x/proj", HOME).at(-1)).toBe('permissions.comm_read.filesystem={"/Users/u"="none", "/Volumes/x/proj"="read"}');
  });

  it("참고 폴더가 홈 자체이거나 홈의 상위면 막을 수 없다 → 예외", () => {
    expect(() => codexReadLimitArgs("/Users/u", HOME)).toThrow();
    expect(() => codexReadLimitArgs("/Users/u/", HOME)).toThrow();
    expect(() => codexReadLimitArgs("/Users", HOME)).toThrow();
    expect(() => codexReadLimitArgs("/", HOME)).toThrow();
  });

  it("토론 + 참고 폴더면 새 턴·resume 모두 제한을 붙인다", () => {
    for (const c of [{ ...base, referenceDir: "/repo" }, { ...base, referenceDir: "/repo", resumeId: "tid" }]) {
      const args = buildCodexArgs(c);
      expect(args.join(" ")).toContain('default_permissions="comm_read"');
      expect(args.at(-1)).toBe("-");
    }
  });

  it("참고 폴더가 없거나 구현자면 붙이지 않는다", () => {
    expect(buildCodexArgs(base).join(" ")).not.toContain("default_permissions");
    expect(buildCodexArgs({ ...base, writable: true }).join(" ")).not.toContain("default_permissions");
  });
});
