import type { AgentInfo } from "../../server/types.ts";
import { statusLabel, usageText, visibleAgents } from "../agentStatus.ts";

/** 사이드바 에이전트 상태 줄: 초록=연결됨, 빨강=그 외. 문제 있는 에이전트는 해결 방법을 한 줄씩 보여준다. */
export function AgentStatusBar(props: { agents: AgentInfo[]; refreshing: boolean; onRefresh(): void; onManage(): void }) {
  const list = visibleAgents(props.agents);
  const problems = list.filter((a) => a.status.state !== "ok");
  return (
    <section className="agent-status" aria-label="에이전트 상태">
      <div className="agent-status-row">
        <ul>
          {list.map((a) => (
            <li key={a.id} title={statusLabel(a.status)}>
              <span className={`dot ${a.status.state === "ok" ? "dot-ok" : "dot-bad"}`} aria-hidden="true" />
              {a.displayName}
              <span className="sr-only"> {statusLabel(a.status)}</span>
            </li>
          ))}
        </ul>
        <button type="button" className="icon-button" onClick={props.onRefresh} disabled={props.refreshing}
          aria-label="상태 다시 확인" title="상태 다시 확인">{props.refreshing ? "…" : "↻"}</button>
        <button type="button" className="icon-button" onClick={props.onManage} aria-label="에이전트 관리" title="에이전트 관리">⚙</button>
      </div>
      {list.filter((a) => a.usage).map((a) => {
        const u = usageText(a.usage!);
        return <p key={`usage-${a.id}`} className="agent-usage" title={u.title}>{a.displayName}: {u.text}</p>;
      })}
      {problems.map((a) => (
        <p key={a.id} className="agent-problem">
          {a.displayName}: {statusLabel(a.status)}{a.status.state !== "ok" && a.status.hint ? ` — ${a.status.hint}` : ""}
        </p>
      ))}
    </section>
  );
}
