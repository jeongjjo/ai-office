import type { AgentInfo } from "../api.ts";
import type { SessionView } from "../sessionView.ts";
import { ROLE_LABELS, SLOT_LABELS } from "../labels.ts";

export function StatusBar(props: { view: SessionView; agents: AgentInfo[]; onStop?: () => void }) {
  const { view, agents } = props;
  const byId = new Map(agents.map((a) => [a.id, a]));
  // 후속 구간이면 진행 표시를 구간 기준으로
  const seg = view.segment;
  const done = seg ? Math.max(view.currentRound - seg.startRound + 1, 0) : view.currentRound;
  const total = seg ? seg.rounds : view.rounds;
  const progress = total ? Math.min(done / total, 1) : 0;
  const roundLabel = `${seg ? `후속 ${seg.index} · ` : ""}R${done || 0} / ${total}`;
  return (
    <div className="status-bar">
      {view.participants.map((p) => {
        const a = byId.get(p.agentId);
        const s = view.slotStates[p.slotId] ?? { state: "idle" };
        return (
          <div key={p.slotId} className={`slot slot-${s.state}`}>
            <div className="avatar" style={{ borderColor: a?.color }}>{a?.avatar ?? "🤖"}</div>
            <div className="slot-text">
              <b style={{ color: a?.color }}>{p.label}</b>
              <small>{ROLE_LABELS[p.role]}</small>
              <span className="slot-state">
                {s.state === "tool" ? `🔎 ${s.detail ?? SLOT_LABELS.tool}` : s.state === "writing" ? `✍️ ${SLOT_LABELS.writing}` : SLOT_LABELS[s.state]}
              </span>
            </div>
          </div>
        );
      })}
      <div className="round">
        <span>{view.messages.at(-1)?.round === "summary" ? "결론 정리" : roundLabel}</span>
        <div className="progress"><div style={{ width: `${progress * 100}%` }} /></div>
      </div>
      {view.status === "running" && props.onStop && (
        <button className="stop" onClick={props.onStop}>중지</button>
      )}
    </div>
  );
}
