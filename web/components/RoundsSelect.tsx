import { MAX_CONSENSUS_ROUNDS } from "../../server/orchestrator/consensus.ts";

export type RoundsChoice = { rounds: number } | { untilConsensus: true; unlimited?: true };

/** select 값("1"~"5" | "consensus" | "unlimited") → 요청 본문 값 */
export function parseRoundsChoice(value: string): RoundsChoice {
  if (value === "unlimited") return { untilConsensus: true, unlimited: true };
  return value === "consensus" ? { untilConsensus: true } : { rounds: Number(value) };
}

export function RoundsSelect(props: { value: string; onChange: (value: string) => void }) {
  return (
    <>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
        <option value="consensus">합의할 때까지 (최대 {MAX_CONSENSUS_ROUNDS})</option>
        <option value="unlimited">무제한 (합의 또는 결론 버튼까지)</option>
      </select>
      {props.value === "unlimited" && (
        <small className="rounds-warn">⚠ 합의하거나 '지금 결론 내기'를 누를 때까지 계속 진행되어 구독 사용량이 계속 나갑니다.</small>
      )}
    </>
  );
}
