import { useRef, useCallback, useEffect, useState } from "react";
import type { SessionMeta } from "../server/types.ts";
import { approvePlan, archiveSession, concludeSession, createExecution, createSession, discardExecution, rejectPlan, type ExecutionRequest, deleteSession, fetchAgents, followupSession, listSessions, nextRound, refreshAgents, retrySession, sendDirective, stopSession, type AgentInfo } from "./api.ts";
import { AgentStatusBar } from "./components/AgentStatusBar.tsx";
import { AgentManager } from "./components/AgentManager.tsx";
import { visibleAgents } from "./agentStatus.ts";
import { useSessionStream } from "./useSessionStream.ts";
import { NewSessionForm } from "./components/NewSessionForm.tsx";
import { StatusBar } from "./components/StatusBar.tsx";
import { ChatLog } from "./components/ChatLog.tsx";
import { ResultCard } from "./components/ResultCard.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { FollowupForm } from "./components/FollowupForm.tsx";
import { DirectiveForm } from "./components/DirectiveForm.tsx";
import { roundsChoiceValue } from "./components/RoundsSelect.tsx";
import { ModeTabs, type Mode } from "./components/ModeTabs.tsx";
import { DuelForm } from "./components/DuelForm.tsx";
import { EvidenceProvider, evidenceEnabled } from "./components/Evidence.tsx";
import { DeleteConfirm } from "./components/DeleteConfirm.tsx";
import { runDelete } from "./deleteFlow.ts";
import { ExecuteForm } from "./components/ExecuteForm.tsx";
import { ExecPhases } from "./components/ExecPhases.tsx";
import { PlanCard } from "./components/PlanCard.tsx";
import { ChangesPanel } from "./components/ChangesPanel.tsx";

export function App() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [selected, setSelected] = useState<string | null>(() => new URLSearchParams(location.search).get("s"));
  const [showForm, setShowForm] = useState(!selected);
  const [generation, setGeneration] = useState(0);
  const [mode, setMode] = useState<Mode>("debate");
  const [showArchived, setShowArchived] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SessionMeta | null>(null);
  const confirmDelete = useRef<HTMLDialogElement>(null);
  const view = useSessionStream(showForm ? null : selected, generation);

  const refresh = useCallback(() => listSessions().then(setSessions).catch(() => {}), []);
  // 에이전트 상태 재확인은 ↻ 버튼으로만 (그 밖엔 서버 시작 1회 + 프롬프트 전송 직전에 서버가 확인)
  const [checking, setChecking] = useState(false);
  const recheckAgents = useCallback(() => {
    setChecking(true);
    refreshAgents().then(setAgents).catch(() => {}).finally(() => setChecking(false));
  }, []);
  const manager = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    fetchAgents().then(setAgents).catch(() => {});
    refresh();
  }, [refresh]);
  // 남은 한도는 발언이 끝날 때 서버 메모리에서 바뀐다 → 목록과 같이 다시 받는다 (상태 재확인 없는 메모리 조회)
  const loadAgents = useCallback(() => fetchAgents().then(setAgents).catch(() => {}), []);
  // 세션 상태가 바뀌면 목록 배지 갱신
  useEffect(() => {
    refresh();
    loadAgents();
  }, [view.status, refresh, loadAgents]);

  const running = sessions.some((s) => s.status === "running");
  const selectedMeta = sessions.find((s) => s.id === selected);
  const deletePending = !!selectedMeta?.deletePending;
  // 실행 세션 요청 뒤: 목록 갱신 + 스트림 재구독 (승인하면 끝난 스트림이 다시 진행된다)
  const afterExec = async () => {
    await refresh();
    setGeneration((g) => g + 1);
  };
  const startExecution = async (input: ExecutionRequest) => {
    const { id } = await createExecution(input);
    await refresh();
    select(id);
  };
  // 새 세션 폼이나 다른 세션을 보고 있으면 진행 중 세션의 SSE를 구독하지 않는다
  // → 진행 중인 세션이 있는 동안은 목록을 주기적으로 다시 받아 종료를 감지한다
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { refresh(); loadAgents(); }, 3000);
    return () => clearInterval(t);
  }, [running, refresh, loadAgents]);

  const drawer = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const mobile = matchMedia("(max-width: 760px)");
    const close = () => drawer.current?.close();
    mobile.addEventListener("change", close);
    return () => mobile.removeEventListener("change", close);
  }, []);

  const select = (id: string) => {
    drawer.current?.close();
    setSelected(id);
    setShowForm(false);
    history.replaceState(null, "", `?s=${id}`);
  };
  const navigation = (
    <>
      <h1>AI 회의실</h1>
      <AgentStatusBar agents={agents} refreshing={checking} onRefresh={recheckAgents}
        onManage={() => { drawer.current?.close(); manager.current?.showModal(); }} />
      <button className="primary" onClick={() => {
        drawer.current?.close();
        setShowForm(true);
      }}>+ 새 세션</button>
      <SessionList sessions={sessions} selected={showForm ? null : selected} onSelect={select}
        showArchived={showArchived} onToggleArchived={() => setShowArchived((v) => !v)}
        onArchive={(id, archived) => {
          archiveSession(id, archived).then(refresh).catch((e) => alert(e instanceof Error ? e.message : String(e)));
        }}
        onDelete={(s) => {
          setDeleteTarget(s);
          confirmDelete.current?.showModal();
        }} />
    </>
  );
  return (
    <div className="app">
      <aside>{navigation}</aside>
      <dialog ref={drawer} aria-label="세션 목록" onClose={() => trigger.current?.focus()}
        onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
        <aside>
          <button className="drawer-close" onClick={() => drawer.current?.close()}>닫기</button>
          {navigation}
        </aside>
      </dialog>
      <DeleteConfirm dialogRef={confirmDelete} target={deleteTarget} onConfirm={async () => {
        if (!deleteTarget) return;
        await runDelete(deleteTarget.id, selected, {
          del: deleteSession,
          // 보고 있던 세션을 지웠으면 빈 상태(새 세션 폼)로 돌린다
          onDeletedSelected: () => {
            setSelected(null);
            setShowForm(true);
            history.replaceState(null, "", location.pathname);
          },
          refresh,
        });
      }} />
      <AgentManager dialogRef={manager} agents={agents} onChanged={(list) => (list ? setAgents(list) : fetchAgents().then(setAgents).catch(() => {}))} />
      <main>
        <button className="drawer-open" ref={trigger} aria-haspopup="dialog"
          onClick={() => drawer.current?.showModal()}>☰ 세션 목록</button>
        {showForm ? (
          agents.length ? (
            <div className="mode-wrap">
            <ModeTabs mode={mode} onChange={setMode} />
            <div id="mode-panel" role="tabpanel" aria-labelledby={`mode-tab-${mode}`}>
            {mode === "duel" ? <DuelForm agents={visibleAgents(agents)} /> : mode === "execute" ? (
              <ExecuteForm agents={visibleAgents(agents)} sessions={sessions} disabled={running} onSubmit={startExecution} />
            ) : (
            <NewSessionForm
              agents={visibleAgents(agents)}
              disabled={running}
              onSubmit={async (input) => {
                const { id } = await createSession(input);
                await refresh();
                select(id);
              }}
            />
            )}
            </div>
            </div>
          ) : (
            <p className="empty">에이전트 목록을 불러오는 중…</p>
          )
        ) : view.loadError ? (
          <div className="banner banner-failed load-error">
            <p>{view.loadError}</p>
            <p>목록에서 다른 세션을 선택하거나 새 세션을 시작하세요.</p>
            <button className="primary" onClick={() => setShowForm(true)}>+ 새 세션</button>
          </div>
        ) : (
          <>
            <StatusBar key={`status-${selected}`} view={view} agents={agents}
              onStop={selected ? () => stopSession(selected).catch(() => {}) : undefined}
              onConclude={selected && !view.exec ? () => concludeSession(selected) : undefined} />
            {view.exec && selected && (
              <>
                <ExecPhases view={view} />
                <PlanCard key={`plan-${selected}`} view={view} disabled={running}
                  onApprove={async (hashes) => { await approvePlan(selected, hashes); await afterExec(); }}
                  onReject={async () => { await rejectPlan(selected); await afterExec(); }}
                  onReplan={async () => {
                    // 같은 입력으로 새 계획: 원본 = 세션 참고 폴더, 구현자·검토자 = 참가자 순서
                    await rejectPlan(selected);
                    await startExecution({
                      requirement: selectedMeta?.execution?.fromSessionId && view.topic === "토론 결론 기반 구현" ? "" : view.topic,
                      projectDir: view.referenceDir ?? "", implementer: view.participants[0]!.agentId, reviewer: view.participants[1]!.agentId,
                      ...(selectedMeta?.execution?.fromSessionId ? { fromSessionId: selectedMeta.execution.fromSessionId } : {}),
                    });
                  }} />
              </>
            )}
            {/* 진행 중 지시: 결론 정리가 시작되면 받지 않는다 (서버 409와 같은 기준) */}
            {selected && !view.exec && view.status === "running" && view.messages.at(-1)?.round !== "summary" && (
              <DirectiveForm key={`directive-${selected}`} view={view} onSubmit={(text) => sendDirective(selected, text)}
                onContinue={(round) => nextRound(selected, round)} onConclude={() => concludeSession(selected)} />
            )}
            {/* 근거 링크: 참고 폴더 세션의 발언·결론 속 `경로:라인`을 클릭하면 조각 패널 */}
            <EvidenceProvider key={`evidence-${selected}`} sessionId={selected} enabled={evidenceEnabled(sessions.find((s) => s.id === selected))}>
              <ChatLog key={selected} view={view} agents={agents} />
              {view.exec && selected && <ChangesPanel key={`changes-${selected}`} sessionId={selected} view={view} onDiscard={async () => { await discardExecution(selected); await afterExec(); }} />}
              {!view.exec && <ResultCard key={`result-${selected}`} view={view} retryDisabled={running || deletePending}
                onRetry={selected ? async (mode) => {
                  try {
                    await retrySession(selected, mode);
                  } finally {
                    // 재확인 결과(끊긴 에이전트)를 상태 줄에도 반영
                    fetchAgents().then(setAgents).catch(() => {});
                  }
                  await refresh();
                  setGeneration((g) => g + 1);
                } : undefined} />}
            </EvidenceProvider>
            {selected && !view.exec && !deletePending && view.status !== "running" && view.status !== "idle" && view.status !== "awaiting_approval" && (
              <FollowupForm
                key={`followup-${selected}`}
                initialRounds={view.segment
                  ? roundsChoiceValue(!!view.segment.untilConsensus, view.segment.rounds, !!view.segment.confirmEachRound)
                  : roundsChoiceValue(view.untilConsensus, view.rounds, !!view.confirmEachRound)}
                disabled={running}
                onSubmit={async (question, rounds) => {
                  await followupSession(selected, { question, ...rounds });
                  await refresh();
                  setGeneration((g) => g + 1);
                }}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
