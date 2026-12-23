import { useEffect, useState } from "react";
import type { AgentInfo } from "../api.ts";
import type { SessionView } from "../sessionView.ts";
import { EXEC_ROLE_LABELS, EXEC_ROUND_LABELS, ROLE_LABELS, SLOT_LABELS, STATUS_LABELS } from "../labels.ts";
import { isUnlimited } from "../../server/orchestrator/consensus.ts";

export function StatusBar(props: { view: SessionView; agents: AgentInfo[]; onStop?: () => void; onConclude?: () => Promise<void> }) {
  const { view, agents } = props;
  const [concluding, setConcluding] = useState(false);
  const byId = new Map(agents.map((a) => [a.id, a]));
  // 후속 구간이면 진행 표시를 구간 기준으로
  const seg = view.segment;
  const done = seg ? Math.max(view.currentRound - seg.startRound + 1, 0) : view.currentRound;
  const total = seg ? seg.rounds : view.rounds;
  const progress = total ? Math.min(done / total, 1) : 0;
  const untilConsensus = seg ? !!seg.untilConsensus : view.untilConsensus;
  // 라운드마다 확인은 숨은 상한(50)을 보여주지 않는다
  const confirm = seg ? !!seg.confirmEachRound : !!view.confirmEachRound;
  const limit = isUnlimited(untilConsensus, total) ? "무제한" : `${untilConsensus ? "최대 " : ""}${total}`;
  const counter = view.paused ? `R${done || 0} · 확인 대기` : confirm ? `R${done || 0} · 라운드마다 확인` : `R${done || 0} / ${limit}`;
  const roundLabel = `${seg ? `후속 ${seg.index} · ` : ""}${counter}`;
  // 종료된 세션은 마지막 메시지가 summary로 남아도 정리 중이 아니다
  const summarizing = view.status === "running" && view.messages.at(-1)?.round === "summary";
  // 결론 요청 상태는 다음 구간(후속 질문)에서 다시 쓸 수 있게 running이 끝나면 풀린다
  useEffect(() => { if (view.status !== "running") setConcluding(false); }, [view.status]);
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
              <small>{view.exec ? (EXEC_ROLE_LABELS[p.role] ?? ROLE_LABELS[p.role]) : ROLE_LABELS[p.role]}</small>
              <span className="slot-state">
                {s.state === "tool" ? `🔎 ${s.detail ?? SLOT_LABELS.tool}` : s.state === "writing" ? `✍️ ${SLOT_LABELS.writing}` : SLOT_LABELS[s.state]}
              </span>
            </div>
          </div>
        );
      })}
      <div className="round">
        <span>{view.exec ? (view.status === "running" ? `${EXEC_ROUND_LABELS[view.currentRound] ?? "준비"} 중` : STATUS_LABELS[view.status]) : summarizing ? "결론 정리" : roundLabel}</span>
        {!confirm && !view.exec && <div className="progress"><div style={{ width: `${progress * 100}%` }} /></div>}
      </div>
      {view.status === "running" && !summarizing && props.onConclude && (
        <button className="conclude" disabled={concluding}
          onClick={() => { setConcluding(true); props.onConclude!().catch(() => setConcluding(false)); }}>
          {concluding ? "결론 요청됨" : "지금 결론 내기"}
        </button>
      )}
      {view.status === "running" && props.onStop && (
        <button className="stop" onClick={props.onStop}>중지</button>
      )}
    </div>
  );
}
