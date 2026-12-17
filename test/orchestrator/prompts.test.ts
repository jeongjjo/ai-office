import { describe, expect, it } from "vitest";
import {
  buildFallbackPrompt, buildSummaryPrompt, buildSystemPrompt, buildTurnPrompt, CONVERGE_MARKER, SUMMARY_SECTIONS,
} from "../../server/orchestrator/prompts.ts";
import type { Participant } from "../../server/types.ts";

const A: Participant = { slotId: "s1", agentId: "claude", role: "proposer", label: "Claude" };
const B: Participant = { slotId: "s2", agentId: "codex", role: "critic", label: "Codex" };
const C: Participant = { slotId: "s3", agentId: "codex", role: "free", label: "Codex #2" };

describe("buildSystemPrompt", () => {
  it("역할마다 다르고 분량 제한·파일 금지·다른 참가자를 포함한다", () => {
    const [a, b, c] = [A, B, C].map((p) => buildSystemPrompt(p, "주제X", [A, B, C]));
    expect(new Set([a, b, c]).size).toBe(3);
    for (const s of [a, b, c]) {
      expect(s).toContain("400단어");
      expect(s).toContain("작업 폴더 밖");
      expect(s).toContain("주제X");
    }
    expect(a).toContain("Codex #2");
  });
});

describe("buildTurnPrompt", () => {
  const args = { participant: B, topic: "주제X", newMessages: [{ label: "Claude", role: "proposer" as const, text: "A의 발언" }] };
  it("마지막 라운드에만 수렴 지시가 들어간다", () => {
    expect(buildTurnPrompt({ ...args, round: 3, totalRounds: 3 })).toContain(CONVERGE_MARKER);
    expect(buildTurnPrompt({ ...args, round: 1, totalRounds: 3 })).not.toContain(CONVERGE_MARKER);
    expect(buildTurnPrompt({ ...args, round: 1, totalRounds: 1 })).toContain(CONVERGE_MARKER);
  });
  it("새 발언의 라벨과 본문을 포함한다", () => {
    const s = buildTurnPrompt({ ...args, round: 1, totalRounds: 3 });
    expect(s).toContain("Claude");
    expect(s).toContain("A의 발언");
  });
});

describe("buildSummaryPrompt / buildFallbackPrompt", () => {
  const transcript = [{ label: "Claude", role: "proposer" as const, round: 1, text: "첫 발언" }];
  it("결론 형식 네 섹션 헤더를 포함한다", () => {
    const s = buildSummaryPrompt({ topic: "주제X", transcript });
    expect(SUMMARY_SECTIONS).toEqual(["## 결론 요약", "## 근거", "## 남은 이견", "## 다음 액션"]);
    for (const h of SUMMARY_SECTIONS) expect(s).toContain(h);
    expect(s).toContain("첫 발언");
  });
  it("폴백 프롬프트는 전체 기록과 라운드 지시를 포함한다", () => {
    const s = buildFallbackPrompt({ participant: A, round: 2, totalRounds: 2, topic: "주제X", transcript });
    expect(s).toContain("첫 발언");
    expect(s).toContain(CONVERGE_MARKER);
  });

describe("buildSystemPrompt 참고 폴더", () => {
  it("참고 폴더 경로와 읽기 전용 규칙을 알려준다", () => {
    const s = buildSystemPrompt(A, "주제X", [A, B], "/repo");
    expect(s).toContain("/repo");
    expect(s).toContain("읽기 전용");
  });
  it("참고 폴더가 없으면 경로 안내가 없다", () => {
    expect(buildSystemPrompt(A, "주제X", [A, B])).not.toContain("참고 폴더");
  });
});
});
