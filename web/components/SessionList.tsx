import type { SessionMeta } from "../../server/types.ts";
import { STATUS_LABELS } from "../labels.ts";

export function SessionList(props: {
  sessions: SessionMeta[];
  selected: string | null;
  onSelect: (id: string) => void;
  showArchived: boolean;
  onToggleArchived: () => void;
  onArchive: (id: string, archived: boolean) => void;
  onDelete: (s: SessionMeta) => void;
}) {
  const archivedCount = props.sessions.filter((s) => s.archived).length;
  const shown = props.sessions.filter((s) => !!s.archived === props.showArchived);
  return (
    <>
      <ul className="session-list">
        {shown.map((s) => {
          // 진행 중(준비 중 포함)이면 서버가 409로 거부한다 → 미리 막는다
          const busy = s.status === "running";
          // 삭제가 중간에 실패한 세션: 다시 삭제만 허용 (서버도 보관·후속 질문·재시도를 거부)
          const pending = !!s.deletePending;
          return (
            <li key={s.id} className={s.id === props.selected ? "selected" : ""}>
              <button className="session-select" aria-current={s.id === props.selected ? "true" : undefined} onClick={() => props.onSelect(s.id)}>
                <span className="session-topic">{s.topic}</span>
                {pending
                  ? <span className="badge badge-failed">삭제 미완료</span>
                  : <span className={`badge badge-${s.status}`}>{STATUS_LABELS[s.status]}</span>}
              </button>
              <span className="session-actions">
                <button type="button" disabled={busy || pending} aria-label={`${s.archived ? "꺼내기" : "보관"}: ${s.topic}`}
                  onClick={() => props.onArchive(s.id, !s.archived)}>{s.archived ? "꺼내기" : "보관"}</button>
                <button type="button" disabled={busy} aria-label={`삭제: ${s.topic}`} onClick={() => props.onDelete(s)}>삭제</button>
              </span>
            </li>
          );
        })}
        {shown.length === 0 && <li className="empty">{props.showArchived ? "보관한 세션이 없어" : "아직 세션이 없어"}</li>}
      </ul>
      <button type="button" className="archive-toggle" aria-pressed={props.showArchived} onClick={props.onToggleArchived}>
        {props.showArchived ? "← 목록으로" : `보관함 보기 (${archivedCount})`}
      </button>
    </>
  );
}
