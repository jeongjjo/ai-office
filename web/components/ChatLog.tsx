import { useEffect, useRef } from "react";
import { SafeMarkdown } from "./SafeMarkdown.tsx";
import type { AgentInfo } from "../api.ts";
import type { SessionView } from "../sessionView.ts";
import { ROLE_LABELS } from "../labels.ts";

export function ChatLog(props: { view: SessionView; agents: AgentInfo[] }) {
  const { view, agents } = props;
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const byAgent = new Map(agents.map((a) => [a.id, a]));
  const bySlot = new Map(view.participants.map((p) => [p.slotId, p]));
  const lastText = view.messages.at(-1)?.text.length ?? 0;

  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [view.messages.length, lastText]);

  return (
    <div
      className="chat-log"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {view.topic && (
        <div className="topic">
          📌 {view.topic}
          {view.referenceDir && <div className="ref-dir">📁 참고 폴더: <code>{view.referenceDir}</code></div>}
        </div>
      )}
      {view.messages.map((m, i) => {
        if (m.round === "followup") {
          return (
            <div key={i} className="followup-divider">
              <span>💬 후속 질문 {m.ordinal}</span>
              <p>{m.text}</p>
            </div>
          );
        }
        const p = bySlot.get(m.slotId);
        const a = p ? byAgent.get(p.agentId) : undefined;
        return (
          <div key={i} className={`msg ${m.done ? "" : "msg-live"} ${m.round === "summary" ? "msg-summary" : ""}`}>
            <div className="msg-avatar" style={{ background: a?.color }}>{a?.avatar}</div>
            <div className="msg-body">
              <div className="msg-head">
                <b>{p?.label}</b>
                <span>{p ? ROLE_LABELS[p.role] : ""} · {m.round === "summary" ? `결론 정리 (${m.ordinal ?? 1}차)` : `R${m.round}`}</span>
              </div>
              {m.text ? (
                <SafeMarkdown>{m.text}</SafeMarkdown>
              ) : m.done ? (
                // 끝난 세션의 빈 발언 = 도중에 중지·실패해 저장되지 않은 발언 (델타는 저장하지 않는다)
                <p className="interrupted">(중단된 발언 — 저장된 내용 없음)</p>
              ) : (
                <p className="typing">생각 중…</p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
