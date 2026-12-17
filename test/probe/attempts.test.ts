import { describe, expect, it } from "vitest";
import { attemptedTarget, initTools, structurallyBlocked, toolCalls } from "../../scripts/probe/attempts.ts";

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
