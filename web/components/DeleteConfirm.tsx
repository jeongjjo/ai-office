import { useEffect, useId, useState, type RefObject } from "react";
import type { SessionMeta } from "../../server/types.ts";

/** 완전 삭제 확인 창. 안전한 쪽(취소)에 초기 포커스, 실패하면 창 안에 오류를 보여준다. */
export function DeleteConfirm(props: { dialogRef: RefObject<HTMLDialogElement | null>; target: SessionMeta | null; onConfirm(): Promise<void> }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setBusy(false);
    setError("");
  }, [props.target]);
  return (
    <dialog ref={props.dialogRef} className="delete-confirm" aria-labelledby={`${id}-title`} aria-describedby={`${id}-desc`}>
      <h2 id={`${id}-title`}>세션 삭제</h2>
      <p id={`${id}-desc`}>
        <strong className="delete-topic">{props.target?.topic}</strong>
        세션 기록·결론·작업 폴더를 지워. 되돌릴 수 없어.
      </p>
      {error && <p className="delete-error" role="alert">{error}</p>}
      <div className="delete-actions">
        {/* 취소가 DOM상 첫 버튼: autofocus가 없어도 showModal 초기 포커스가 안전한 쪽으로 간다 */}
        <form method="dialog">
          <button value="cancel" autoFocus disabled={busy}>취소</button>
        </form>
        <button type="button" className="danger" disabled={busy || !props.target} onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await props.onConfirm();
            props.dialogRef.current?.close();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}>{busy ? "삭제 중…" : "삭제"}</button>
      </div>
    </dialog>
  );
}
