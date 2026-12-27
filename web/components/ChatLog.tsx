import { useEffect, useRef } from "react";
import { MarkdownCard } from "./MarkdownCard.tsx";
import { ToolList } from "./ToolList.tsx";
import type { AgentInfo } from "../api.ts";
import type { SessionView } from "../sessionView.ts";
import { EXEC_ROUND_LABELS, ROLE_LABELS } from "../labels.ts";
import { stripAgreement } from "../../server/orchestrator/consensus.ts";

const ROUNDS_END_LABELS: Record<string, string> = {
  consensus: "🤝 합의 도달 — 결론 정리",
  max: "⏱ 최대 라운드 도달 — 결론 정리",
  user: "⏩ 사용자 요청 — 결론 정리",
};

/** 멈춤 구분선: 기다리는 중 / 계속 / 결론 선택 / 기다리다 중지·끊김 */
const PAUSE_LABELS: Record<string, (round: number) => string> = {
  waiting: (r) => `⏸ R${r} 끝 · 확인 대기`,
  continued: (r) => `▶ R${r} 뒤 계속`,
  concluded: (r) => `⏹ R${r} 뒤 결론`,
  ended: (r) => `⏹ R${r} 확인 대기 중 종료`,
};

export function ChatLog(props: { view: SessionView; agents: AgentInfo[] }) {
  const { view, agents } = props;
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const byAgent = new Map(agents.map((a) => [a.id, a]));
  const bySlot = new Map(view.participants.map((p) => [p.slotId, p]));
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !content.current) return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(content.current, { box: "border-box" });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className={view.exec ? "chat-log chat-log-exec" : "chat-log"}
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      <div className="chat-content" ref={content}>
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
          if (m.round === "directive") {
            return (
              <div key={i} className="followup-divider directive-divider">
                <span>📣 지시</span>
                <p>{m.text}</p>
              </div>
            );
          }
          if (m.round === "pause") {
            return (
              <div key={i} className={`rounds-end-divider pause-divider ${m.text === "waiting" ? "pause-waiting" : ""}`}>
                {PAUSE_LABELS[m.text]?.(m.ordinal ?? 0) ?? `R${m.ordinal}`}
              </div>
            );
          }
          if (m.round === "retry") {
            return (
              <div key={i} className="rounds-end-divider retry-divider">
                {m.text === "conclude" ? "↻ 여기까지로 결론" : `↻ 재시도 (R${m.ordinal}부터)`}
              </div>
            );
          }
          if (m.round === "rounds_end") {
            return <div key={i} className="rounds-end-divider">{ROUNDS_END_LABELS[m.text] ?? m.text}</div>;
          }
          const p = bySlot.get(m.slotId);
          const a = p ? byAgent.get(p.agentId) : undefined;
          return (
            <div key={i} className={`msg ${m.done ? "" : "msg-live"} ${m.round === "summary" ? "msg-summary" : ""}`}>
              <div className="msg-avatar" style={{ background: a?.color }}>{a?.avatar}</div>
              <div className="msg-body">
                <MarkdownCard text={m.agreement ? stripAgreement(m.text) : m.text}>
                  <b>{p?.label}</b>
                  <span>{view.exec
                    ? (typeof m.round === "number" ? EXEC_ROUND_LABELS[m.round] : "") ?? ""
                    : <>{p ? ROLE_LABELS[p.role] : ""} · {m.round === "summary" ? `결론 정리 (${m.ordinal ?? 1}차)` : m.independent ? "R1 · 독립 답변" : `R${m.round}`}</>}</span>
                  {m.agreement && (
                    <span className={`agreement ${m.agreement.agreed ? "agreed" : "disagreed"}`}>
                      {m.agreement.agreed ? "🤝 합의" : `⚔ 쟁점${m.agreement.issue ? `: ${m.agreement.issue}` : " 남음"}`}
                    </span>
                  )}
                </MarkdownCard>
                <ToolList tools={m.tools} notice={m.notice} referenceDir={view.referenceDir} />
                {!m.text && (m.done ? (
                  // 끝난 세션의 빈 발언 = 도중에 중지·실패해 저장되지 않은 발언 (델타는 저장하지 않는다)
                  <p className="interrupted">(중단된 발언 — 저장된 내용 없음)</p>
                ) : (
                  <p className="typing">생각 중…</p>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
