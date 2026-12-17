import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, loadAgentConfigs } from "../../server/agents/registry.ts";
import { ClaudeCliAgent } from "../../server/agents/claudeCli.ts";
import { CodexCliAgent } from "../../server/agents/codexCli.ts";

const tmpJson = (v: unknown) => {
  const p = join(mkdtempSync(join(tmpdir(), "reg-")), "agents.json");
  writeFileSync(p, JSON.stringify(v));
  return p;
};

describe("registry", () => {
  it("agents.json에서 두 에이전트를 읽는다", () => {
    const cfgs = loadAgentConfigs("agents.json");
    expect(cfgs.map((c) => c.id)).toEqual(["claude", "codex"]);
  });

  it("알 수 없는 adapter나 중복 id는 throw", () => {
    expect(() => loadAgentConfigs(tmpJson([{ id: "x", displayName: "X", adapter: "nope", color: "#000", avatar: "x" }]))).toThrow();
    const a = { id: "x", displayName: "X", adapter: "claude-cli", color: "#000", avatar: "x" };
    expect(() => loadAgentConfigs(tmpJson([a, a]))).toThrow();
  });

  it("adapter 종류별 구현체를 만든다", () => {
    const [claude, codex] = loadAgentConfigs("agents.json");
    expect(createAdapter(claude)).toBeInstanceOf(ClaudeCliAgent);
    expect(createAdapter(codex)).toBeInstanceOf(CodexCliAgent);
  });
});
