import { describe, expect, it } from "vitest";
import {
  buildFallbackPrompt, buildIndependentPrompt, buildSummaryPrompt, buildSystemPrompt, buildTurnPrompt, CONVERGE_MARKER, SUMMARY_SECTIONS,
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
  it("근거 파일은 화면이 링크로 만드는 `상대경로:라인` 형식으로 쓰게 한다", () => {
    const s = buildSystemPrompt(A, "주제X", [A, B], "/repo");
    expect(s).toContain("`상대경로:라인`");
    expect(s).toContain("`상대경로:시작-끝`");
  });
  it("참고 폴더가 없으면 경로 안내가 없다", () => {
    expect(buildSystemPrompt(A, "주제X", [A, B])).not.toContain("참고 폴더");
  });
});
});

describe("후속 질문 프롬프트", () => {
  const nm = [{ label: "Codex", role: "critic" as const, text: "B의 마지막 발언" }];
  it("buildTurnPrompt followup: 머리말 [후속 질문 · 라운드 1/2], 질문과 직전 결론 포함", () => {
    const s = buildTurnPrompt({
      participant: A, round: 1, totalRounds: 2, topic: "주제X", newMessages: nm,
      followup: { question: "권한 부분 더 파봐", previousResult: "직전결론본문" },
    });
    expect(s).toContain("[후속 질문 · 라운드 1/2]");
    expect(s).toContain("권한 부분 더 파봐");
    expect(s).toContain("직전 결론");
    expect(s).toContain("직전결론본문");
    expect(s).toContain("B의 마지막 발언");
  });
  it("followup 없으면 기존 머리말 [라운드 1/3] 그대로", () => {
    const s = buildTurnPrompt({ participant: A, round: 1, totalRounds: 3, topic: "주제X", newMessages: nm });
    expect(s).toContain("[라운드 1/3]");
    expect(s).not.toContain("후속 질문");
  });
  const transcript = [
    { label: "Claude", role: "proposer" as const, round: 1, text: "첫 발언" },
    { label: "Codex", role: "critic" as const, round: 2, text: "후속 발언" },
  ];
  it("buildFallbackPrompt: 후속 구간 시작 라운드 앞에 '후속 질문: q1' 구분선, 직전 결론 포함", () => {
    const s = buildFallbackPrompt({
      participant: A, round: 1, totalRounds: 1, topic: "주제X", transcript,
      followups: [{ question: "q1", startRound: 2 }], previousResult: "직전결론본문",
    });
    expect(s).toContain("후속 질문: q1");
    expect(s.indexOf("첫 발언")).toBeLessThan(s.indexOf("후속 질문: q1"));
    expect(s.indexOf("후속 질문: q1")).toBeLessThan(s.indexOf("후속 발언"));
    expect(s).toContain("직전결론본문");
  });
  it("buildSummaryPrompt 누적: 후속 질문 목록·직전 결론·'최신 결론 전체' 지시 포함, 4섹션 헤더 포함", () => {
    const s = buildSummaryPrompt({ topic: "주제X", transcript, followups: [{ question: "q1", startRound: 2 }], previousResult: "직전결론본문" });
    expect(s).toContain("q1");
    expect(s).toContain("직전결론본문");
    expect(s).toContain("최신 결론 전체");
    for (const h of SUMMARY_SECTIONS) expect(s).toContain(h);
  });
  it("buildSummaryPrompt followups 없으면 직전 결론 문구 없음", () => {
    const s = buildSummaryPrompt({ topic: "주제X", transcript });
    expect(s).not.toContain("직전 결론");
    expect(s).not.toContain("후속 질문");
  });
});

describe("합의 모드 프롬프트", () => {
  const args = { participant: A, topic: "주제", newMessages: [] };
  it("헤더·합의 표시 지시, 상한 전엔 수렴 지시 없음", () => {
    const s = buildTurnPrompt({ ...args, round: 2, totalRounds: 10, untilConsensus: true });
    expect(s).toContain("[라운드 2 · 합의할 때까지 (최대 10)]");
    expect(s).toContain("[합의: 예]");
    expect(s).toContain("[합의: 아니오 - ");
    expect(s).not.toContain(CONVERGE_MARKER);
  });
  it("상한 라운드에서만 수렴 지시", () => {
    expect(buildTurnPrompt({ ...args, round: 10, totalRounds: 10, untilConsensus: true })).toContain(CONVERGE_MARKER);
  });
  it("비판자에게만 사소한 쟁점이면 예 지시", () => {
    expect(buildTurnPrompt({ ...args, participant: B, round: 1, totalRounds: 10, untilConsensus: true })).toContain("결론을 바꿀 정도가 아니면");
    expect(buildTurnPrompt({ ...args, round: 1, totalRounds: 10, untilConsensus: true })).not.toContain("결론을 바꿀 정도가 아니면");
  });
  it("숫자 모드엔 합의 지시 없음", () => {
    expect(buildTurnPrompt({ ...args, round: 1, totalRounds: 3 })).not.toContain("[합의:");
  });
  it("후속 질문 헤더", () => {
    const s = buildTurnPrompt({ ...args, round: 1, totalRounds: 10, untilConsensus: true, followup: { question: "q" } });
    expect(s).toContain("[후속 질문 · 라운드 1 · 합의할 때까지 (최대 10)]");
  });
  it("무제한(상한 50)은 헤더에 최대를 안 쓰고 마지막 지시도 숨은 상한에서만", () => {
    const s = buildTurnPrompt({ ...args, round: 2, totalRounds: 50, untilConsensus: true });
    expect(s).toContain("[라운드 2 · 합의할 때까지]");
    expect(s).not.toContain("최대");
    expect(s).not.toContain(CONVERGE_MARKER);
  });
  it("폴백 프롬프트도 같은 헤더·지시", () => {
    const s = buildFallbackPrompt({ participant: A, round: 2, totalRounds: 10, topic: "주제", transcript: [], untilConsensus: true });
    expect(s).toContain("[라운드 2 · 합의할 때까지 (최대 10)]");
    expect(s).toContain("[합의: 예]");
  });
});

describe("사용자 지시", () => {
  const a1 = { slotId: "s1", label: "Claude", role: "proposer" as const, round: 1, text: "a1" };
  const b1 = { slotId: "s2", label: "Codex", role: "critic" as const, round: 1, text: "b1" };

  it("턴 프롬프트: 지시는 발언 사이 구분선, 지시 줄에 우선 반영 문구", () => {
    const p = buildTurnPrompt({
      participant: A, round: 2, totalRounds: 3, topic: "주제X",
      newMessages: [{ directive: "비용은 빼", round: 2 }, { label: "Codex", role: "critic", text: "b1", round: 1 }],
    });
    expect(p).toMatch(/📣 사용자 지시: 비용은 빼[\s\S]*### Codex/);
    expect(p).toContain("사용자 지시를 우선 반영해");
  });

  it("지시가 없으면 우선 반영 문구도 없다", () => {
    const p = buildTurnPrompt({ participant: A, round: 2, totalRounds: 3, topic: "주제X", newMessages: [{ label: "Codex", role: "critic", text: "b1" }] });
    expect(p).not.toContain("사용자 지시");
  });

  it("지시만 있고 새 발언이 없어도 지시가 들어간다", () => {
    const p = buildTurnPrompt({ participant: A, round: 2, totalRounds: 3, topic: "주제X", newMessages: [{ directive: "짧게", round: 2 }] });
    expect(p).toContain("📣 사용자 지시: 짧게");
  });

  it("결론: 전체 기록의 위치대로 구분선, 지시 목록 섹션", () => {
    const s = buildSummaryPrompt({ topic: "주제X", transcript: [a1, b1], directives: [{ text: "X", round: 1, position: 1 }] });
    expect(s).toMatch(/### R1 · Claude[\s\S]*📣 사용자 지시: X[\s\S]*### R1 · Codex/);
    expect(s).toContain("사용자 지시 (순서대로):\n1. X");
  });

  it("결론: 지시가 없으면 목록 섹션 없음", () => {
    expect(buildSummaryPrompt({ topic: "주제X", transcript: [a1, b1] })).not.toContain("사용자 지시");
  });

  it("폴백: 전체 기록의 위치대로 구분선 (끝 위치 포함)", () => {
    const s = buildFallbackPrompt({
      participant: A, round: 2, totalRounds: 2, topic: "주제X", transcript: [a1, b1],
      directives: [{ text: "X", round: 1, position: 1 }, { text: "Y", round: 2, position: 2 }],
    });
    expect(s).toMatch(/### R1 · Claude[\s\S]*📣 사용자 지시: X[\s\S]*### R1 · Codex[\s\S]*📣 사용자 지시: Y/);
  });

  it("후속 질문 구분선과 지시가 함께 있어도 둘 다 위치대로", () => {
    const a2 = { ...a1, round: 2, text: "a2" };
    const s = buildSummaryPrompt({
      topic: "주제X", transcript: [a1, b1, a2], followups: [{ question: "q1", startRound: 2 }], previousResult: "r",
      directives: [{ text: "X", round: 2, position: 2 }],
    });
    expect(s).toMatch(/### R1 · Codex[\s\S]*후속 질문: q1[\s\S]*📣 사용자 지시: X[\s\S]*### R2 · Claude/);
  });
});

describe("라운드마다 확인 프롬프트", () => {
  const msg = { label: "Claude", role: "proposer" as const, text: "a1" };
  const check = (p: string, round: number) => {
    expect(p).toContain(`[라운드 ${round} · 라운드마다 확인`);
    expect(p).not.toMatch(/\/50|최대/); // 숨은 상한을 알리지 않는다
    expect(p).not.toContain(CONVERGE_MARKER);
    expect(p).not.toContain("[합의");
  };

  it("턴: 머리에 라운드마다 확인, 상한·수렴 지시·합의 지시 없음 (상한 라운드여도)", () => {
    check(buildTurnPrompt({ participant: B, round: 3, totalRounds: 50, topic: "주제X", newMessages: [msg], confirmEachRound: true }), 3);
    check(buildTurnPrompt({ participant: B, round: 50, totalRounds: 50, topic: "주제X", newMessages: [msg], confirmEachRound: true }), 50);
  });

  it("독립·폴백도 같은 머리", () => {
    check(buildIndependentPrompt({ participant: A, totalRounds: 50, topic: "주제X", confirmEachRound: true }), 1);
    check(buildFallbackPrompt({ participant: A, round: 2, totalRounds: 50, topic: "주제X", transcript: [{ ...msg, round: 1 }], confirmEachRound: true }), 2);
  });
});

