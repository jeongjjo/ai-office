import { MAX_CONSENSUS_ROUNDS } from "../../server/orchestrator/consensus.ts";

export type RoundsChoice = { rounds: number } | { untilConsensus: true };

/** select 값("1"~"5" | "consensus") → 요청 본문 값 */
export function parseRoundsChoice(value: string): RoundsChoice {
  return value === "consensus" ? { untilConsensus: true } : { rounds: Number(value) };
}

export function RoundsSelect(props: { value: string; onChange: (value: string) => void }) {
  return (
    <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
      {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
      <option value="consensus">합의할 때까지 (최대 {MAX_CONSENSUS_ROUNDS})</option>
    </select>
  );
}
