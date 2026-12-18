import { describe, expect, it } from "vitest";
import { MAX_CONSENSUS_ROUNDS, UNLIMITED_ROUNDS, consensusCap, isUnlimited, parseAgreement, stripAgreement } from "../../server/orchestrator/consensus.ts";

describe("parseAgreement", () => {
  it("마지막 줄 [합의: 예] → agreed", () => {
    expect(parseAgreement("본문\n\n[합의: 예]")).toEqual({ agreed: true });
  });
  it("[합의: 아니오 - 쟁점] → issue 포함", () => {
    expect(parseAgreement("본문\n[합의: 아니오 - 비용 추정 근거]")).toEqual({ agreed: false, issue: "비용 추정 근거" });
  });
  it("굵게·백틱·공백 장식을 허용한다", () => {
    for (const t of ["x\n**[합의: 예]**", "x\n`[합의: 예]`", "x\n[합의:예]  ", "x\n[합의: 예]\n\n"]) {
      expect(parseAgreement(t)).toEqual({ agreed: true });
    }
  });
  it("흔한 변형(끝 마침표·콜론 앞 공백·전각 콜론·목록/인용/기울임 표시)도 인정", () => {
    for (const t of ["x\n[합의: 예].", "x\n[합의 : 예]", "x\n[합의：예]", "x\n- [합의: 예]", "x\n> [합의: 예]", "x\n_[합의: 예]_"]) {
      expect(parseAgreement(t), t).toEqual({ agreed: true });
    }
    expect(parseAgreement("x\n[합의: 아니오 비용]")).toEqual({ agreed: false, issue: "비용" });
    expect(stripAgreement("본문\n- [합의: 예].")).toBe("본문");
  });
  it("표시가 마지막 비어있지 않은 줄이 아니면 무시", () => {
    expect(parseAgreement("[합의: 예]\n이후 문장")).toBeUndefined();
  });
  it("표시 없음 → undefined", () => {
    expect(parseAgreement("그냥 발언")).toBeUndefined();
  });
});

describe("stripAgreement", () => {
  it("표시 줄을 떼고 끝 공백 정리", () => {
    expect(stripAgreement("본문\n\n[합의: 예]\n")).toBe("본문");
  });
  it("표시 없으면 그대로", () => {
    expect(stripAgreement("본문\n[합의: 예]는 중간")).toBe("본문\n[합의: 예]는 중간");
  });
});

it("상한은 10", () => expect(MAX_CONSENSUS_ROUNDS).toBe(10));

describe("합의 표시: '예' 뒤 임의 문자열", () => {
  it.each(["[합의: 예산 문제로 보류]", "[합의: 예외 조건 미해결]", "[합의: 예 - 단 비용은 이견]"])("%s 는 합의로 보지 않는다", (mark) => {
    expect(parseAgreement(`본문\n${mark}`)).toBeUndefined();
    expect(stripAgreement(`본문\n${mark}`)).toBe(`본문\n${mark}`);
  });
  it("아니오 뒤 쟁점은 그대로 허용", () => {
    expect(parseAgreement("본문\n[합의: 아니오 - 예산]")).toEqual({ agreed: false, issue: "예산" });
  });
});


describe("무제한 모드 (숨은 상한)", () => {
  it("상한: 무제한 값이면 50, 아니면 10", () => {
    expect(UNLIMITED_ROUNDS).toBe(50);
    expect(consensusCap(UNLIMITED_ROUNDS)).toBe(50);
    expect(consensusCap(3)).toBe(MAX_CONSENSUS_ROUNDS);
    expect(consensusCap(10)).toBe(MAX_CONSENSUS_ROUNDS);
  });
  it("무제한 판정은 합의 모드 + 상한 50일 때만", () => {
    expect(isUnlimited(true, 50)).toBe(true);
    expect(isUnlimited(true, 10)).toBe(false);
    expect(isUnlimited(false, 50)).toBe(false);
  });
});
