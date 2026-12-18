import { describe, expect, it } from "vitest";
import { assignSlots, pickSummarizer } from "../../server/orchestrator/participants.ts";
import { loadAgentConfigs } from "../../server/agents/registry.ts";
import type { Participant } from "../../server/types.ts";

const cfgs = loadAgentConfigs("agents.json");

describe("assignSlots", () => {
  it("같은 에이전트 중복 시 slotId는 모두 다르고 라벨에 번호를 붙인다", () => {
    const ps = assignSlots(
      [{ agentId: "claude", role: "proposer" }, { agentId: "claude", role: "critic" }, { agentId: "codex", role: "free" }],
      cfgs,
    );
    expect(new Set(ps.map((p) => p.slotId)).size).toBe(3);
    expect(ps.map((p) => p.label)).toEqual(["Claude #1", "Claude #2", "Codex"]);
    expect(ps.map((p) => p.role)).toEqual(["proposer", "critic", "free"]);
  });

  it("참가자 1명·5명, 미등록 agentId는 throw", () => {
    expect(() => assignSlots([{ agentId: "claude", role: "proposer" }], cfgs)).toThrow();
    expect(() => assignSlots(Array(5).fill({ agentId: "claude", role: "free" }), cfgs)).toThrow();
    expect(() => assignSlots([{ agentId: "claude", role: "free" }, { agentId: "gemini", role: "free" }], cfgs)).toThrow();
  });
});

describe("pickSummarizer", () => {
  const p = (slotId: string, role: Participant["role"]): Participant => ({ slotId, agentId: "a", role, label: slotId });
  it("첫 proposer 슬롯", () => {
    expect(pickSummarizer([p("s1", "critic"), p("s2", "proposer"), p("s3", "proposer")]).slotId).toBe("s2");
  });
  it("proposer가 없으면 첫 슬롯", () => {
    expect(pickSummarizer([p("s1", "critic"), p("s2", "critic")]).slotId).toBe("s1");
  });
});
