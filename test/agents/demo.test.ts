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

describe("demoAdapter 합의 모드", () => {
  const prompt = (round: number, untilConsensus?: boolean) =>
    buildTurnPrompt({ participant: p, round, totalRounds: 10, topic: "주제", newMessages: [], untilConsensus });
  async function texts(prompts: string[]) {
    const a = demoAdapter(cfg, 0);
    const out: string[] = [];
    for (const pr of prompts) {
      for await (const e of a.run({ prompt: pr, systemPrompt: "", cwd: "/tmp", mode: "discuss", signal: new AbortController().signal })) {
        if (e.type === "final") out.push(e.text);
      }
    }
    return out;
  }
  it("첫 발언 아니오, 둘째부터 예", async () => {
    const [t1, t2] = await texts([prompt(1, true), prompt(2, true)]);
    expect(t1.trim().endsWith("[합의: 아니오 - 데모 쟁점]")).toBe(true);
    expect(t2.trim().endsWith("[합의: 예]")).toBe(true);
  });
  it("숫자 모드엔 표시 없음", async () => {
    const [t] = await texts([prompt(1)]);
    expect(t).not.toContain("[합의:");
  });
});

describe("demoAdapter 실행 모드", () => {
  it("계획 요청엔 섹션을 갖춘 계획, 구현자는 사본에 파일을 쓰고, 검토자는 형식 맞춘 한 줄", async () => {
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { buildPlanPrompt, missingSections } = await import("../../server/execution/prompts.ts");
    const { parseReview } = await import("../../server/execution/policy.ts");
    expect(missingSections(await finalText(buildPlanPrompt("요구")))).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "demo-ws-"));
    const run = async (role: "implementer" | "reviewer") => {
      const evs: AgentEvent[] = [];
      for await (const e of demoAdapter(cfg, 0).run({ prompt: "x", systemPrompt: "", cwd: dir, mode: "execute", execution: { role, workspaceDir: dir }, signal: new AbortController().signal })) evs.push(e);
      const f = evs.find((e) => e.type === "final");
      return f?.type === "final" ? f.text : "";
    };
    await run("implementer");
    expect(readFileSync(join(dir, "comm-demo.txt"), "utf8")).toContain("데모");
    expect(parseReview(await run("reviewer")).findings).toHaveLength(1);
  });
});
