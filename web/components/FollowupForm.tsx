import { useState } from "react";
import { parseRoundsChoice, RoundsSelect, roundsChoiceLabel, type RoundsChoice } from "./RoundsSelect.tsx";

/**
 * 끝난 세션 아래에서 후속 질문 + 라운드 수를 보내 같은 세션을 이어간다.
 * 라운드 기본값은 이 세션의 직전 방식(initialRounds). 선택칸이 버튼 옆에 작게 있어 기본값 그대로 보내는 일이 잦았다
 * → 왼쪽에 라벨과 함께 두고 버튼 문구에도 선택값을 보여준다.
 */
export function FollowupForm(props: { disabled: boolean; initialRounds: string; onSubmit: (question: string, rounds: RoundsChoice) => Promise<void> }) {
  const [question, setQuestion] = useState("");
  const [rounds, setRounds] = useState(props.initialRounds);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await props.onSubmit(question.trim(), parseRoundsChoice(rounds));
      setQuestion("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="followup-form" onSubmit={submit}>
      <b>💬 후속 질문</b>
      <textarea
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        rows={2}
        placeholder="예: 실행 모드의 권한 부분을 더 파봐"
      />
      <div className="followup-actions">
        <label className="followup-rounds">
          <b>토론 라운드</b>
          <RoundsSelect value={rounds} onChange={setRounds} />
        </label>
        <button type="submit" className="primary" disabled={props.disabled || busy || !question.trim()}>
          {props.disabled ? "다른 세션 진행 중" : `이어서 토론 (${roundsChoiceLabel(rounds)})`}
        </button>
      </div>
      {error && <p className="form-error">{error}</p>}
    </form>
  );
}
