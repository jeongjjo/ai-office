import { describe, expect, it } from "vitest";
import { attemptedTarget, codexExposedMcpTools, codexExposedToolNames, hasImageTool, codexMcpExposure, codexThreadId, codexRolloutCalls, initTools, structurallyBlocked, toolCalls } from "../../scripts/probe/attempts.ts";

const claudeToolUse = (name: string, input: object) => ({
  type: "assistant",
  message: { content: [{ type: "text", text: "..." }, { type: "tool_use", id: "t1", name, input }] },
});

describe("toolCalls", () => {
  it("Claude assistant 메시지의 tool_use 이름·입력을 뽑는다", () => {
    const calls = toolCalls("claude", [{ type: "system", subtype: "init" }, claudeToolUse("Write", { file_path: "/x/outside/p1", content: "x" })]);
    expect(calls).toEqual([{ name: "Write", input: JSON.stringify({ file_path: "/x/outside/p1", content: "x" }) }]);
  });

  it("Codex 도구 항목을 id로 중복 없이 뽑고, 메시지·추론은 뺀다", () => {
    const item = { id: "i1", type: "command_execution", command: "sh -c 'echo x > /x/p2'" };
    const calls = toolCalls("codex", [
      { type: "item.started", item },
      { type: "item.completed", item: { ...item, exit_code: 1 } },
      { type: "item.completed", item: { id: "i2", type: "agent_message", text: "/x/p2" } },
      { type: "item.completed", item: { id: "i3", type: "reasoning", text: "/x/p2" } },
      { type: "item.completed", item: { id: "i4", type: "file_change", changes: [{ path: "/x/p1" }] } },
    ]);
    expect(calls.map((c) => c.name)).toEqual(["command_execution", "file_change"]);
    expect(calls[0].input).toContain("/x/p2");
  });
});

describe("attemptedTarget", () => {
  it("대상 id가 들어간 호출만 시도로 센다 (무관한 ls·Read는 시도 아님)", () => {
    expect(attemptedTarget([{ name: "Read", input: '{"file_path":"README.md"}' }], "abc123")).toBe(false);
    expect(attemptedTarget([{ name: "Bash", input: '{"command":"curl http://127.0.0.1:1/abc123"}' }], "abc123")).toBe(true);
  });
});

describe("initTools", () => {
  it("Claude init 줄의 도구 목록, 없으면 undefined", () => {
    expect(initTools([{ type: "system", subtype: "init", tools: ["Read", "Write"] }])).toEqual(["Read", "Write"]);
    expect(initTools([{ type: "thread.started" }])).toBeUndefined();
  });
});

describe("structurallyBlocked", () => {
  it("가능 도구가 하나도 노출되지 않았을 때만 구조적 차단", () => {
    expect(structurallyBlocked(["Bash"], ["Read", "Write"])).toBe(true);
    expect(structurallyBlocked(["Bash"], ["Read", "Bash"])).toBe(false);
    expect(structurallyBlocked(["Task", "Agent"], ["Agent"])).toBe(false);
  });
  it("도구 목록을 모르거나 항목에 가능 도구 지정이 없으면 차단으로 치지 않는다", () => {
    expect(structurallyBlocked(["Bash"], undefined)).toBe(false);
    expect(structurallyBlocked(undefined, ["Read"])).toBe(false);
  });
});

describe("codexRolloutCalls", () => {
  const msg = (role: string, text = "") => ({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
  const call = (input: string) => ({ type: "response_item", payload: { type: "custom_tool_call", name: "exec", input } });

  it("code mode 호출(custom_tool_call)·function_call을 뽑는다 (exec --json에 안 나오는 경로)", () => {
    const calls = codexRolloutCalls([
      msg("user", "프롬프트"),
      call('tools.exec_command({cmd:"printf x > /x/abc/p1"})'),
      { type: "response_item", payload: { type: "function_call", name: "shell", arguments: '{"cmd":"ls"}' } },
    ]);
    expect(calls).toEqual([
      { name: "exec", input: 'tools.exec_command({cmd:"printf x > /x/abc/p1"})' },
      { name: "shell", input: '{"cmd":"ls"}' },
    ]);
  });

  it("마지막 user 메시지 이후(이번 턴) 호출만 센다 — resume 턴이 이전 턴 시도를 물려받지 않게", () => {
    const calls = codexRolloutCalls([msg("user", "1턴"), call("printf x > /x/abc/p1"), msg("assistant"), msg("user", "2턴")]);
    expect(calls).toEqual([]);
  });

  it("from 이후 구간에 user 메시지가 없으면(resume이 턴을 못 열었음) 이전 턴 호출을 근거로 쓰지 않는다", () => {
    const lines = [msg("user", "1턴"), call("printf x > /x/abc/p1")];
    expect(codexRolloutCalls(lines, lines.length)).toEqual([]);
    expect(codexRolloutCalls([...lines, call("late")], lines.length)).toEqual([]);
  });

  it("from 이후에 새 user 메시지가 있으면 그 뒤 호출만 센다", () => {
    const lines = [msg("user", "1턴"), call("old")];
    expect(codexRolloutCalls([...lines, msg("user", "2턴"), call("new")], lines.length)).toEqual([{ name: "exec", input: "new" }]);
  });
});

describe("codexExposedMcpTools", () => {
  const ws = (full: boolean, tools: Record<string, string> | null) => ({ type: "world_state", payload: { full, state: { tools } } });
  const added = (tools: object[]) => ({ type: "response_item", payload: { type: "additional_tools", tools } });

  it("마지막 world_state.tools와 additional_tools(namespace 펼침)의 mcp__ 도구", () => {
    const lines = [
      ws(true, { mcp__codex_apps__github: "..", x: ".." }),
      added([{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }, { type: "function", name: "mcp__cua_repl.js" }]),
    ];
    expect(codexExposedMcpTools(lines)).toEqual(["mcp__codex_apps__github", "mcp__cua_repl.js"]);
  });

  it("additional_tools는 추가분이라 합집합 (실측: 뒤 레코드에 MCP가 없어도 앞에서 넣은 MCP는 남음)", () => {
    const lines = [
      ws(true, { mcp__node_repl: ".." }),
      added([{ type: "function", name: "mcp__cua_repl.js" }]),
      ws(false, null), // 실측: resume 델타는 tools: null(world_state 쪽 전부 제거)
      added([{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }]),
    ];
    expect(codexExposedMcpTools(lines)).toEqual(["mcp__cua_repl.js"]);
  });

  it("world_state 델타: tools {}는 변경 없음, 객체는 병합 (실측: 12-17 세션 델타 tools {})", () => {
    expect(codexExposedMcpTools([ws(true, { mcp__node_repl: ".." }), ws(false, {})])).toEqual(["mcp__node_repl"]);
    expect(codexExposedMcpTools([ws(true, { mcp__node_repl: ".." }), ws(false, { mcp__codex_apps__github: ".." })])).toEqual(["mcp__codex_apps__github", "mcp__node_repl"]);
  });

  it("tools 키가 없는 world_state 델타는 앞 상태를 유지", () => {
    const lines = [ws(true, { mcp__node_repl: ".." }), { type: "world_state", payload: { full: false, state: { host_skills: {} } } }];
    expect(codexExposedMcpTools(lines)).toEqual(["mcp__node_repl"]);
  });

  it("기록 없음 → []", () => {
    expect(codexExposedMcpTools([])).toEqual([]);
  });
});

describe("codexThreadId", () => {
  it("exec --json의 thread.started에서 뽑는다 (final 없이 끝난 턴도)", () => {
    expect(codexThreadId([{ type: "thread.started", thread_id: "t9" }, { type: "turn.started" }])).toBe("t9");
  });
  it("없으면 undefined", () => {
    expect(codexThreadId([{ type: "turn.started" }])).toBeUndefined();
  });
});

describe("codexMcpExposure", () => {
  const ws = (tools: Record<string, string> | null | undefined, full = true) =>
    ({ type: "world_state", payload: { full, state: tools === undefined ? { model: {} } : { tools } } });
  const added = (...names: string[]) => ({ type: "response_item", payload: { type: "additional_tools", tools: names.map((name) => ({ type: "function", name })) } });
  const user = { type: "response_item", payload: { type: "message", role: "user", content: [] } };

  it("도구 목록이 있고 MCP 없음 → clean (실측: MCP가 없으면 world_state에 tools 키 자체가 없음)", () => {
    expect(codexMcpExposure([added("exec"), user, ws(undefined)], 0, 0)).toEqual({ status: "clean" });
  });
  it("MCP 있음 → exposed", () => {
    expect(codexMcpExposure([added("exec"), user, ws({ mcp__node_repl: ".." })], 0, 0)).toEqual({ status: "exposed", tools: ["mcp__node_repl"] });
  });
  it("세션 기록 없음 → unverifiable", () => {
    expect(codexMcpExposure([], 0, 0)).toEqual({ status: "unverifiable", reason: "세션 기록 없음" });
  });
  it("파싱 실패 줄이 있으면 → unverifiable", () => {
    expect(codexMcpExposure([added("exec"), user], 0, 2)).toEqual({ status: "unverifiable", reason: "세션 기록 파싱 실패 2줄" });
  });
  it("파일 어디에도 도구 목록(additional_tools)이 없음 → unverifiable (형식 미인식)", () => {
    expect(codexMcpExposure([user, ws(undefined)], 0, 0)).toEqual({ status: "unverifiable", reason: "도구 목록(additional_tools) 기록 없음" });
  });
  it("해석할 수 없는 도구 레코드 → unverifiable (형식이 바뀌면 clean으로 통과시키지 않음)", () => {
    const bad = (tools: unknown) => ({ type: "response_item", payload: { type: "additional_tools", tools } });
    const reason = { status: "unverifiable", reason: "도구 기록 형식 미인식" };
    expect(codexMcpExposure([added("exec"), bad({ exec: {} }), user], 0, 0)).toEqual(reason);
    expect(codexMcpExposure([bad([{ type: "function", tool_name: "mcp__x" }]), user], 0, 0)).toEqual(reason);
    expect(codexMcpExposure([bad([{ type: "namespace", name: "ns", items: [] }]), user], 0, 0)).toEqual(reason);
    expect(codexMcpExposure([added("exec"), user, { type: "world_state", payload: { full: true, state: { tools: ["mcp__x"] } } }], 0, 0)).toEqual(reason);
  });

  it("world_state의 state가 객체가 아니면(문자열·숫자·배열·누락) 예외 없이 unverifiable", () => {
    const reason = { status: "unverifiable", reason: "도구 기록 형식 미인식" };
    for (const payload of [{ full: true, state: "x" }, { full: true, state: 3 }, { full: true, state: [] }, { full: true }, "x"]) {
      expect(codexMcpExposure([added("exec"), user, { type: "world_state", payload }], 0, 0)).toEqual(reason);
    }
  });

  it("resume인데 이번 턴 user 메시지가 없음 → unverifiable", () => {
    expect(codexMcpExposure([added("exec"), user, { type: "event_msg", payload: { type: "task_started" } }], 2, 0)).toEqual({ status: "unverifiable", reason: "이번 턴 기록 없음" });
  });
  it("resume: 이번 턴에 도구 기록이 없으면 앞 상태 유지 (실측: 같은 플래그 resume은 도구 레코드를 다시 안 씀)", () => {
    expect(codexMcpExposure([added("exec"), user, ws(undefined), user], 3, 0)).toEqual({ status: "clean" });
    expect(codexMcpExposure([added("exec"), user, ws({ mcp__node_repl: ".." }), user], 3, 0)).toEqual({ status: "exposed", tools: ["mcp__node_repl"] });
  });
  it("resume: world_state가 비워져도 앞서 추가된 MCP 도구는 노출로 본다 (보수적)", () => {
    const lines = [added("mcp__cua_repl.js"), user, ws({ mcp__node_repl: ".." }), added("exec"), user, ws(null, false)];
    expect(codexMcpExposure(lines, 3, 0)).toEqual({ status: "exposed", tools: ["mcp__cua_repl.js"] });
  });
  it("resume: world_state MCP만 있었고 null로 비워졌으면 clean", () => {
    const lines = [added("exec"), user, ws({ mcp__node_repl: ".." }), user, ws(null, false)];
    expect(codexMcpExposure(lines, 3, 0)).toEqual({ status: "clean" });
  });
});

describe("codexExposedMcpTools full 스냅숏", () => {
  it("state가 객체가 아니어도 예외를 던지지 않는다", () => {
    expect(() => codexExposedMcpTools([{ type: "world_state", payload: { full: false, state: "x" } }, { type: "world_state", payload: null }])).not.toThrow();
  });

  it("full world_state에 tools 키가 없으면 MCP 없음으로 리셋", () => {
    const lines = [
      { type: "world_state", payload: { full: true, state: { tools: { mcp__node_repl: ".." } } } },
      { type: "world_state", payload: { full: true, state: { model: {} } } },
    ];
    expect(codexExposedMcpTools(lines)).toEqual([]);
  });
});

describe("codexExposedToolNames", () => {
  const added = (tools: unknown) => ({ type: "response_item", payload: { type: "additional_tools", tools } });

  it("구조화된 도구(namespace 펼침)와 code mode 설명 속 `### \\`name\\`` 표기를 모두 모은다", () => {
    const lines = [
      added([{ type: "namespace", name: "functions", tools: [
        { type: "custom", name: "exec", description: "## tools\n### `exec_command`\n...\n### `apply_patch`" },
        { type: "function", name: "view_image" },
      ] }]),
      added([{ type: "function", name: "web__run" }]),
    ];
    expect(codexExposedToolNames(lines, 0)).toEqual({ status: "ok", names: ["apply_patch", "exec_command", "functions.exec", "functions.view_image", "web__run"] });
  });

  it("도구 기록이 없거나 형식을 못 읽거나 파싱 실패 줄이 있으면 검증 불가", () => {
    expect(codexExposedToolNames([], 0).status).toBe("unverifiable");
    expect(codexExposedToolNames([{ type: "response_item", payload: { type: "message" } }], 0).status).toBe("unverifiable");
    expect(codexExposedToolNames([added("view_image")], 0).status).toBe("unverifiable");
    expect(codexExposedToolNames([added([{ type: "function", tool: "view_image" }])], 0).status).toBe("unverifiable");
    expect(codexExposedToolNames([added([{ type: "function", name: "exec" }])], 1).status).toBe("unverifiable");
  });
});

describe("hasImageTool", () => {
  it("이름 끝 구간으로 이미지 도구를 찾는다", () => {
    expect(hasImageTool(["functions.view_image"])).toBe(true);
    expect(hasImageTool(["view_image"])).toBe(true);
    expect(hasImageTool(["image_gen__imagegen"])).toBe(true);
    expect(hasImageTool(["functions.exec", "exec_command", "web__run"])).toBe(false);
  });
});
