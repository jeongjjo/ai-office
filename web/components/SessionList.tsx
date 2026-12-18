import type { SessionMeta } from "../../server/types.ts";
import { STATUS_LABELS } from "../labels.ts";

export function SessionList(props: { sessions: SessionMeta[]; selected: string | null; onSelect: (id: string) => void }) {
  return (
    <ul className="session-list">
      {props.sessions.map((s) => (
        <li key={s.id} className={s.id === props.selected ? "selected" : ""}>
          <button aria-current={s.id === props.selected ? "true" : undefined} onClick={() => props.onSelect(s.id)}>
            <span className="session-topic">{s.topic}</span>
            <span className={`badge badge-${s.status}`}>{STATUS_LABELS[s.status]}</span>
          </button>
        </li>
      ))}
      {props.sessions.length === 0 && <li className="empty">아직 세션이 없어</li>}
    </ul>
  );
}
