import { useCallback, useEffect, useState } from "react";
import type { SessionMeta } from "../server/types.ts";
import { createSession, fetchAgents, listSessions, stopSession, type AgentInfo } from "./api.ts";
import { useSessionStream } from "./useSessionStream.ts";
import { NewSessionForm } from "./components/NewSessionForm.tsx";
import { StatusBar } from "./components/StatusBar.tsx";
import { ChatLog } from "./components/ChatLog.tsx";
import { ResultCard } from "./components/ResultCard.tsx";
import { SessionList } from "./components/SessionList.tsx";

export function App() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [selected, setSelected] = useState<string | null>(() => new URLSearchParams(location.search).get("s"));
  const [showForm, setShowForm] = useState(!selected);
  const view = useSessionStream(showForm ? null : selected);

  const refresh = useCallback(() => listSessions().then(setSessions).catch(() => {}), []);
  useEffect(() => {
    fetchAgents().then(setAgents).catch(() => {});
    refresh();
  }, [refresh]);
  // 세션 상태가 바뀌면 목록 배지 갱신
  useEffect(() => {
    refresh();
  }, [view.status, refresh]);

  const select = (id: string) => {
    setSelected(id);
    setShowForm(false);
    history.replaceState(null, "", `?s=${id}`);
  };
  const running = sessions.some((s) => s.status === "running");

  return (
    <div className="app">
      <aside>
        <h1>AI 회의실</h1>
        <button className="primary" onClick={() => setShowForm(true)}>+ 새 세션</button>
        <SessionList sessions={sessions} selected={showForm ? null : selected} onSelect={select} />
      </aside>
      <main>
        {showForm ? (
          agents.length ? (
            <NewSessionForm
              agents={agents}
              disabled={running}
              onSubmit={async (input) => {
                const { id } = await createSession(input);
                await refresh();
                select(id);
              }}
            />
          ) : (
            <p className="empty">에이전트 목록을 불러오는 중…</p>
          )
        ) : (
          <>
            <StatusBar view={view} agents={agents} onStop={selected ? () => stopSession(selected).catch(() => {}) : undefined} />
            <ChatLog view={view} agents={agents} />
            <ResultCard view={view} />
          </>
        )}
      </main>
    </div>
  );
}
