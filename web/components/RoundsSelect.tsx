import { isUnlimited, MAX_CONSENSUS_ROUNDS } from "../../server/orchestrator/consensus.ts";

export type RoundsChoice = { rounds: number } | { untilConsensus: true; unlimited?: true } | { confirmEachRound: true };

/** select 값("1"~"5" | "consensus" | "unlimited" | "confirm") → 요청 본문 값 */
export function parseRoundsChoice(value: string): RoundsChoice {
  if (value === "confirm") return { confirmEachRound: true };
  if (value === "unlimited") return { untilConsensus: true, unlimited: true };
  return value === "consensus" ? { untilConsensus: true } : { rounds: Number(value) };
}

/** 세션에 저장된 방식(untilConsensus, rounds) → select 값. 후속 질문 기본값을 직전 방식으로 채울 때 쓴다 */
export function roundsChoiceValue(untilConsensus: boolean, rounds: number, confirmEachRound = false): string {
  if (confirmEachRound) return "confirm";
  if (!untilConsensus) return String(rounds);
  return isUnlimited(true, rounds) ? "unlimited" : "consensus";
}

/** select 값 → 버튼 등에 보일 짧은 문구 */
export function roundsChoiceLabel(value: string): string {
  if (value === "confirm") return "라운드마다 확인";
  if (value === "unlimited") return "무제한";
  if (value === "consensus") return "합의할 때까지";
  return `${value}라운드`;
}

export function RoundsSelect(props: { value: string; onChange: (value: string) => void }) {
  return (
    <>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
        <option value="consensus">합의할 때까지 (최대 {MAX_CONSENSUS_ROUNDS})</option>
        <option value="unlimited">무제한 (합의 또는 결론 버튼까지)</option>
        <option value="confirm">라운드마다 확인</option>
      </select>
      {props.value === "confirm" && (
        <small className="rounds-warn">⚠ 라운드가 끝날 때마다 멈춥니다. 멈춘 동안 다른 세션은 시작할 수 없습니다.</small>
      )}
      {props.value === "unlimited" && (
        <small className="rounds-warn">⚠ 합의하거나 '지금 결론 내기'를 누를 때까지 계속 진행되어 구독 사용량이 계속 나갑니다.</small>
      )}
    </>
  );
}
