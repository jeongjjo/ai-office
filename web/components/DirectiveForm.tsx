import { useId, useState } from "react";
import type { SessionView } from "../sessionView.ts";

/** 진행 중 지시 1건 상한 (server/http.ts MAX_DIRECTIVE_LENGTH와 같게) */
const MAX_LENGTH = 2000;

const directiveCount = (v: SessionView) => v.messages.filter((m) => m.round === "directive").length;

/**
 * 진행 중 토론에 지시를 보낸다. 각 참가자가 자기 다음 턴에 한 번 받는다(진행 중 발언은 끝까지).
 * "대기 N건" = 보낸 건수 − 마운트 이후 저장된 지시 수. 화면 상태라 새로고침하면 사라진다(서버 대기열은 유지).
 */
export function DirectiveForm(props: { view: SessionView; onSubmit: (text: string) => Promise<{ pending: number }> }) {
  const { view } = props;
  const id = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseline] = useState(() => directiveCount(view));
  const [sent, setSent] = useState(0);
  const pending = Math.max(0, sent - (directiveCount(view) - baseline));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    setError(null);
    setBusy(true);
    try {
      await props.onSubmit(value);
      setSent((n) => n + 1);
      setText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="directive-form" onSubmit={submit}>
      <label htmlFor={id}>📣 지시</label>
      <input
        id={id}
        value={text}
        maxLength={MAX_LENGTH}
        onChange={(e) => setText(e.target.value)}
        placeholder="다음 턴부터 반영 (예: 비용 얘기는 빼고 보안 위주로)"
      />
      <button type="submit" disabled={busy || !text.trim()}>보내기</button>
      <span role="status" className="directive-pending">{pending > 0 ? `대기 ${pending}건` : ""}</span>
      {error && <p role="alert" className="form-error">{error}</p>}
    </form>
  );
}
