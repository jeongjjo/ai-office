import { useState } from "react";

/** 끝난 세션 아래에서 후속 질문 + 라운드 수를 보내 같은 세션을 이어간다 */
export function FollowupForm(props: { disabled: boolean; onSubmit: (question: string, rounds: number) => Promise<void> }) {
  const [question, setQuestion] = useState("");
  const [rounds, setRounds] = useState(2);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await props.onSubmit(question.trim(), rounds);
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
        <label>
          라운드{" "}
          <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button type="submit" className="primary" disabled={props.disabled || busy || !question.trim()}>
          {props.disabled ? "다른 세션 진행 중" : "이어서 토론"}
        </button>
      </div>
      {error && <p className="form-error">{error}</p>}
    </form>
  );
}
