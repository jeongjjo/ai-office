import { describe, expect, it } from "vitest";
import { demoAdapter } from "../../server/agents/demo.ts";
import { buildSummaryPrompt, buildTurnPrompt } from "../../server/orchestrator/prompts.ts";
import type { AgentConfig, AgentEvent, Participant } from "../../server/types.ts";

const cfg: AgentConfig = { id: "claude", displayName: "Claude", adapter: "claude-cli", color: "#000", avatar: "x" };
const p: Participant = { slotId: "s1", agentId: "claude", role: "proposer", label: "Claude" };

async function finalText(prompt: string): Promise<string> {
  const evs: AgentEvent[] = [];
  for await (const e of demoAdapter(cfg, 0).run({ prompt, systemPrompt: "", cwd: "/tmp", mode: "discuss", signal: new AbortController().signal })) evs.push(e);
  const f = evs.find((e) => e.type === "final");
  return f?.type === "final" ? f.text : "";
}

describe("demoAdapter", () => {
  it("후속 첫 턴(직전 결론 포함)은 결론이 아니라 발언으로 답한다", async () => {
    const prompt = buildTurnPrompt({
      participant: p, round: 1, totalRounds: 1, topic: "주제", newMessages: [],
      followup: { question: "q", previousResult: "## 결론 요약\n이전" },
    });
    expect(await finalText(prompt)).toContain("데모 발언");
  });

  it("결론 프롬프트(신규·누적)에는 결론으로 답한다", async () => {
    const t = [{ label: "Claude", role: "proposer" as const, round: 1, text: "x" }];
    expect(await finalText(buildSummaryPrompt({ topic: "주제", transcript: t }))).toContain("## 결론 요약");
    expect(await finalText(buildSummaryPrompt({ topic: "주제", transcript: t, followups: [{ question: "q", startRound: 2 }], previousResult: "## 결론 요약\n이전" }))).toContain("## 결론 요약");
  });
});
