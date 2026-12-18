import type { Agreement } from "../types.ts";

/** 합의 모드 라운드 상한 (진짜 무제한은 비용이 끝없이 나가서 두지 않는다) */
export const MAX_CONSENSUS_ROUNDS = 10;
/**
 * 무제한 모드의 숨은 상한: 합의하거나 사용자가 결론을 요청할 때만 끝나는 게 원칙이지만, 끝까지 합의하지 않는
 * 폭주를 막는 마지막 안전장치. 무제한은 별도 플래그 없이 "합의 모드 + rounds 50"으로 저장한다(1~5·10과 안 겹침).
 */
export const UNLIMITED_ROUNDS = 50;
export const consensusCap = (rounds: number) => (rounds === UNLIMITED_ROUNDS ? UNLIMITED_ROUNDS : MAX_CONSENSUS_ROUNDS);
export const isUnlimited = (untilConsensus: boolean, rounds: number) => untilConsensus && rounds === UNLIMITED_ROUNDS;

// 콜론 앞 공백·전각 콜론, 쟁점 앞 구분자 생략까지 허용 (놓치면 다 동의해도 상한까지 돌아 비용이 커진다)
// 쟁점은 '아니오' 뒤에만: '예' 뒤 문자열을 허용하면 [합의: 예산 문제로 보류]가 합의로 잡혀 토론이 조기 종료된다
const MARK = /^\[합의\s*[:：]\s*(?:(예)|아니오(?:\s*[-–—:：]?\s*(.+?))?)\s*\]$/;

/** 마지막 비어있지 않은 줄 위치와 장식(굵게·백틱)을 벗긴 내용 */
function lastLine(text: string): { index: number; body: string } | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    // 목록(-)·인용(>)·굵게/기울임/백틱 장식과 끝 마침표를 벗긴다
    if (t) return { index: i, body: t.replace(/^[-*>_`\s]+|[*_`.\s]+$/g, "") };
  }
  return undefined;
}

/** 발언 마지막 줄의 [합의: 예|아니오 - 쟁점] 표시. 본문 중간의 표시는 무시한다 */
export function parseAgreement(text: string): Agreement | undefined {
  const m = lastLine(text)?.body.match(MARK);
  if (!m) return undefined;
  return m[1] ? { agreed: true } : { agreed: false, ...(m[2] ? { issue: m[2] } : {}) };
}

/** 표시 줄을 떼고 끝 공백을 정리한다 (화면 표시용, 저장 원문은 그대로 둔다) */
export function stripAgreement(text: string): string {
  const last = lastLine(text);
  if (!last || !MARK.test(last.body)) return text;
  return text.split("\n").slice(0, last.index).join("\n").trimEnd();
}
