import { describe, expect, it } from "vitest";
import { buildClaudeArgs, createClaudeMapper, mapClaudeLine } from "../../server/agents/claudeCli.ts";
import { loadFixture, replay } from "../helpers/fixtures.ts";

const base = { prompt: "주제", systemPrompt: "SYS", mode: "discuss" as const };
const impl = { ...base, mode: "execute" as const, writable: true, execution: { role: "implementer" as const, workspaceDir: "/tmp/ws" } };

describe("buildClaudeArgs", () => {
  it("프롬프트는 인자에 넣지 않는다 (stdin으로 전달해 argv 길이 한도 회피)", () => {
    const prompt = "따옴표\" '와'\n개행 $(rm -rf /) " + "가".repeat(5000);
    const args = buildClaudeArgs({ ...base, prompt });
    expect(args).not.toContain(prompt);
    expect(args.some((a) => a.includes("가가가"))).toBe(false);
    expect(args[0]).toBe("-p");
  });

  it("stream-json·verbose·시스템 프롬프트·격리 플래그를 포함한다", () => {
    const args = buildClaudeArgs(base);
    expect(args.join(" ")).toContain("--output-format stream-json");
    expect(args).toContain("--verbose");
    expect(args).toContain("--include-partial-messages");
    expect(args.slice(args.indexOf("--append-system-prompt"), args.indexOf("--append-system-prompt") + 2)).toEqual(["--append-system-prompt", "SYS"]);
    expect(args.slice(args.indexOf("--setting-sources"), args.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "project"]);
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(buildClaudeArgs({ ...base, mode: "execute" as const, execution: { role: "reviewer" as const, workspaceDir: "/w" }, cwd: "/w" })).toContain("--disable-slash-commands");
  });

  it("resumeId가 있을 때만 --resume을 붙인다", () => {
    const withResume = buildClaudeArgs({ ...base, resumeId: "abc" });
    expect(withResume.slice(withResume.indexOf("--resume"), withResume.indexOf("--resume") + 2)).toEqual(["--resume", "abc"]);
    expect(buildClaudeArgs(base)).not.toContain("--resume");
  });

  it("토론 모드: 쓰기·Bash 차단, Read는 허용 목록에 없음", () => {
    const args = buildClaudeArgs(base);
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["WebSearch", "WebFetch"]);
    for (const t of ["Bash", "Edit", "Write"]) expect(args).toContain(t);
  });

  it("model이 있으면 --model을 붙인다", () => {
    const args = buildClaudeArgs(base, "opus");
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "opus"]);
  });
});

describe("mapClaudeLine", () => {
  it("claude-first: 텍스트 델타가 있고 마지막은 비어있지 않은 final + session_id", () => {
    const lines = loadFixture("claude-first");
    const sid = lines.find((o) => o.type === "system" && o.subtype === "init").session_id;
    const evs = replay(lines, mapClaudeLine);
    expect(evs.some((e) => e.type === "text_delta")).toBe(true);
    const last = evs.at(-1)!;
    expect(last.type).toBe("final");
    if (last.type !== "final") return;
    expect(last.text.trim().length).toBeGreaterThan(0);
    expect(last.resumeId).toBe(sid);
    expect(evs[0]).toEqual({ type: "status", state: "thinking" });
  });

  it("claude-websearch: 웹 검색 도구 상태 이벤트를 낸다 (ToolSearch는 숨김)", () => {
    const evs = replay(loadFixture("claude-websearch"), mapClaudeLine);
    const tools = evs.filter((e) => e.type === "status" && e.state === "tool");
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((e) => e.type === "status" && e.detail === "웹 검색")).toBe(true);
  });

  it("is_error result는 error로 매핑한다", () => {
    expect(mapClaudeLine({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom", session_id: "x" }))
      .toEqual([{ type: "error", message: "boom" }]);
  });

  it("모르는 줄은 무시한다", () => {
    expect(mapClaudeLine({ type: "rate_limit_event" })).toEqual([]);
    expect(mapClaudeLine(null)).toEqual([]);
  });

describe("buildClaudeArgs 참고 폴더", () => {
  it("referenceDir가 있으면 --add-dir로 그 폴더만 추가하고 Read는 허용 목록에 넣지 않는다", () => {
    const args = buildClaudeArgs({ ...base, referenceDir: "/repo" });
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual(["--add-dir", "/repo"]);
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["WebSearch", "WebFetch"]);
  });
  it("referenceDir가 없으면 --add-dir 없음", () => {
    expect(buildClaudeArgs(base)).not.toContain("--add-dir");
  });
});
});

describe("buildClaudeArgs 구현자", () => {
  const span = (args: string[], flag: string) => {
    const i = args.indexOf(flag);
    const rest = args.slice(i + 1);
    const end = rest.findIndex((a) => a.startsWith("--"));
    return end === -1 ? rest : rest.slice(0, end);
  };

  it("writable이면 acceptEdits, 허용 목록 없음(경로 없는 Edit/Write 허용은 cwd 밖까지 열 수 있음), 명령·네트워크·하위 에이전트 차단", () => {
    const args = buildClaudeArgs(impl);
    expect(span(args, "--permission-mode")).toEqual(["acceptEdits"]);
    expect(args).not.toContain("--allowedTools");
    const denied = span(args, "--disallowedTools");
    for (const t of ["Bash", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent"]) expect(denied).toContain(t);
    expect(span(args, "--tools")).toEqual(["Read,Glob,Grep,Edit,Write"]);
  });

  it("writable이 없으면 기존 토론 인자 그대로", () => {
    const args = buildClaudeArgs(base);
    expect(span(args, "--allowedTools")).toEqual(["WebSearch", "WebFetch"]);
    expect(span(args, "--disallowedTools")).toEqual(["Bash", "Edit", "Write", "NotebookEdit"]);
    expect(args).not.toContain("--permission-mode");
  });

  it("writable + resumeId면 구현자 플래그와 --resume이 공존", () => {
    const args = buildClaudeArgs({ ...impl, resumeId: "abc" });
    expect(span(args, "--permission-mode")).toEqual(["acceptEdits"]);
    expect(args).not.toContain("--allowedTools");
    expect(span(args, "--resume")).toEqual(["abc"]);
  });

  it("writable + referenceDir는 거부한다 (acceptEdits가 --add-dir 폴더 편집까지 자동 승인 → 원본 쓰기)", () => {
    expect(() => buildClaudeArgs({ ...impl, referenceDir: "/r" })).toThrow(/참고 폴더/);
    expect(buildClaudeArgs({ ...base, referenceDir: "/r" })).toContain("--add-dir");
  });
});

describe("createClaudeMapper 도구 기록", () => {
  const use = (id: string, name: string, input: unknown) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const result = (id: string, is_error?: boolean) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(is_error ? { is_error } : {}) }] } });

  it("assistant의 tool_use를 tool_start로, user의 tool_result를 tool_end로", () => {
    const m = createClaudeMapper();
    expect(m(use("t1", "Read", { file_path: "/r/a.ts" }))).toEqual([{ type: "tool_start", callId: "t1", kind: "read", target: "/r/a.ts" }]);
    expect(m(result("t1", true))).toEqual([{ type: "tool_end", callId: "t1", ok: false }]);
  });

  it("도구별 대상", () => {
    const m = createClaudeMapper();
    const t = (name: string, input: unknown) => (m(use(name, name, input))[0] as any);
    expect(t("Grep", { pattern: "foo", path: "/r/src" })).toMatchObject({ kind: "search", target: "foo in /r/src" });
    expect(t("Glob", { pattern: "**/*.ts" })).toMatchObject({ kind: "search", target: "**/*.ts" });
    expect(t("WebFetch", { url: "https://x.dev" })).toMatchObject({ kind: "web", target: "https://x.dev" });
    expect(t("Bash", { command: "ls -al" })).toMatchObject({ kind: "command", target: "ls -al" });
    expect(t("Task", { prompt: "x" })).toMatchObject({ kind: "other", target: "Task" });
  });

  it("같은 tool_use id는 한 번만, 대상은 500자로 자른다", () => {
    const m = createClaudeMapper();
    const line = use("t1", "Read", { file_path: "/" + "a".repeat(600) });
    const first = m(line);
    expect((first[0] as any).target.length).toBe(500);
    expect(m(line)).toEqual([]);
  });

  it("claude-websearch: 웹 검색 2건 시작·성공, ToolSearch는 숨김", () => {
    const evs = replay(loadFixture("claude-websearch"), createClaudeMapper());
    const starts = evs.filter((e) => e.type === "tool_start");
    expect(starts.map((e) => e.type === "tool_start" && e.target)).toEqual(["서울 날씨 2026년 12월 17일", "오늘 서울 날씨 12월 17일 기온 기상청"]);
    expect(starts.every((e) => e.type === "tool_start" && e.kind === "web")).toBe(true);
    expect(evs.filter((e) => e.type === "tool_end")).toEqual([
      { type: "tool_end", callId: "toolu_01J4Dj4cLfxDa2GhLyRFDeB7", ok: true },
      { type: "tool_end", callId: "toolu_01RWzRiehogcx8XZJZgRMdbf", ok: true },
    ]);
    expect(evs.at(-1)!.type).toBe("final");
  });
});

describe("buildClaudeArgs 토론 지침 격리", () => {
  const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]);

  it("작업 폴더 상위·작업 폴더 안·사용자 전역 지침을 제외하고 자동 메모리를 끈다 (상위 폴더에 홈이 있으면 전역 지침이 프로젝트 지침으로 로드됨, 실측)", () => {
    const s = settingsOf(buildClaudeArgs({ ...base, cwd: "/Users/u/comm/workspaces/x" }));
    expect(s.autoMemoryEnabled).toBe(false);
    for (const p of ["/Users/u/comm/CLAUDE.md", "/Users/u/.claude/CLAUDE.md", "/Users/u/comm/workspaces/x/CLAUDE.md", "/CLAUDE.md"]) {
      expect(s.claudeMdExcludes).toContain(p);
    }
  });

  it("참고 폴더 지침은 제외 목록에 넣지 않는다 (--add-dir는 지침을 자동으로 읽지 않음, 실측)", () => {
    const s = settingsOf(buildClaudeArgs({ ...base, cwd: "/w/x", referenceDir: "/ref" }));
    expect(s.claudeMdExcludes).not.toContain("/ref/CLAUDE.md");
  });
});
