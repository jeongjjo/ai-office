import { useId, useState, type RefObject } from "react";
import type { AdapterKind, AgentInfo, AgentStatus } from "../../server/types.ts";
import { addAgent, refreshAgents, testAgent, updateAgent } from "../api.ts";
import { DEFAULT_LOCAL_BASE_URL, statusLabel } from "../agentStatus.ts";

export type Draft = { adapter: AdapterKind; displayName: string; avatar: string; color: string; model: string; baseUrl: string };

const KIND_LABELS: Record<AdapterKind, string> = { "claude-cli": "Claude CLI", "codex-cli": "Codex CLI", "openai-compat": "로컬 LLM (OpenAI 호환)" };
const DEFAULT_AVATAR: Record<AdapterKind, string> = { "claude-cli": "🤖", "codex-cli": "🛠️", "openai-compat": "🦙" };

export function emptyDraft(kind: AdapterKind): Draft {
  return { adapter: kind, displayName: "", avatar: DEFAULT_AVATAR[kind], color: "#6b7bd6", model: "", baseUrl: kind === "openai-compat" ? DEFAULT_LOCAL_BASE_URL : "" };
}

/**
 * 서버로 보낼 입력. CLI는 주소를 보내지 않는다.
 * 빈 모델도 ""로 보낸다: 빼면 수정 시 서버가 기존 모델을 유지해 "CLI 기본값으로 되돌리기"가 안 된다(서버가 빈 값을 지운다).
 */
export function draftToInput(d: Draft): unknown {
  const model = d.model.trim();
  const base = { adapter: d.adapter, displayName: d.displayName, avatar: d.avatar, color: d.color, model };
  return d.adapter === "openai-compat" ? { ...base, baseUrl: d.baseUrl } : base;
}

function toDraft(a: AgentInfo): Draft {
  return {
    adapter: a.adapter, displayName: a.displayName, avatar: a.avatar, color: a.color, model: a.model ?? "",
    baseUrl: a.adapter === "openai-compat" ? a.baseUrl : "",
  };
}

const describeModel = (a: AgentInfo) =>
  a.adapter === "openai-compat" ? `${a.model} · ${a.baseUrl}` : a.model ? a.model : "CLI 기본 모델";

/** 에이전트 관리 창: 목록(상태·수정·숨김) + 추가/수정 폼 + 로컬 LLM 연결 테스트 */
export function AgentManager(props: { dialogRef: RefObject<HTMLDialogElement | null>; agents: AgentInfo[]; onChanged(list?: AgentInfo[]): void }) {
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft("claude-cli"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<{ status: AgentStatus; models?: string[] } | null>(null);
  const modelsId = useId();

  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setTest(null);
  };
  const open = (id: string | "new", d: Draft) => {
    setEditing(id);
    setDraft(d);
    setError(null);
    setTest(null);
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const reload = async () => props.onChanged(await refreshAgents());

  const save = () =>
    run(async () => {
      if (editing === "new") await addAgent(draftToInput(draft));
      else if (editing) await updateAgent(editing, draftToInput(draft));
      setEditing(null);
      await reload();
    });
  const toggleHidden = (a: AgentInfo) =>
    run(async () => {
      await updateAgent(a.id, { hidden: !a.hidden });
      await reload();
    });
  const runTest = () => run(async () => setTest(await testAgent(draftToInput({ ...draft, displayName: draft.displayName || "테스트" }))));

  const local = draft.adapter === "openai-compat";
  return (
    <dialog ref={props.dialogRef} className="agent-manager" aria-labelledby={`${modelsId}-title`}
      onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
      <div className="agent-manager-body">
        <header>
          <h2 id={`${modelsId}-title`}>에이전트 관리</h2>
          <button type="button" className="icon-button" onClick={() => props.dialogRef.current?.close()} aria-label="닫기">✕</button>
        </header>
        <ul className="agent-list">
          {props.agents.map((a) => (
            <li key={a.id} className={a.hidden ? "is-hidden" : undefined}>
              <span className="agent-avatar" style={{ borderColor: a.color }}>{a.avatar}</span>
              <div className="agent-meta">
                <b>{a.displayName}</b>
                <small>{KIND_LABELS[a.adapter]} · {describeModel(a)}</small>
                <small className={a.status.state === "ok" ? "ok" : "bad"}>
                  {statusLabel(a.status)}{a.status.state !== "ok" && a.status.hint ? ` — ${a.status.hint}` : ""}
                </small>
              </div>
              {a.builtin ? (
                <span className="builtin-badge" title="저장소 agents.json의 기본 에이전트는 바꿀 수 없습니다">🔒 기본</span>
              ) : (
                <span className="agent-actions">
                  <button type="button" disabled={busy} onClick={() => open(a.id, toDraft(a))}>수정</button>
                  <button type="button" disabled={busy} onClick={() => toggleHidden(a)}>{a.hidden ? "다시 표시" : "숨기기"}</button>
                </span>
              )}
            </li>
          ))}
        </ul>

        {editing === null ? (
          <button type="button" className="primary" onClick={() => open("new", emptyDraft("claude-cli"))}>+ 에이전트 추가</button>
        ) : (
          <form className="agent-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
            <h3>{editing === "new" ? "새 에이전트" : "에이전트 수정"}</h3>
            <label className="field">
              <span>종류</span>
              <select value={draft.adapter} disabled={editing !== "new"}
                onChange={(e) => { const k = e.target.value as AdapterKind; set({ ...emptyDraft(k), displayName: draft.displayName, color: draft.color }); }}>
                {(Object.keys(KIND_LABELS) as AdapterKind[]).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
              </select>
            </label>
            <div className="agent-form-row">
              <label className="field grow">
                <span>이름</span>
                <input value={draft.displayName} maxLength={30} required onChange={(e) => set({ displayName: e.target.value })}
                  placeholder={local ? "예: Llama 3" : "예: Claude Haiku"} />
              </label>
              <label className="field">
                <span>아바타</span>
                <input value={draft.avatar} maxLength={8} required size={4} onChange={(e) => set({ avatar: e.target.value })} />
              </label>
              <label className="field">
                <span>색</span>
                <input type="color" value={draft.color} onChange={(e) => set({ color: e.target.value })} />
              </label>
            </div>
            {local && (
              <label className="field">
                <span>주소 (OpenAI 호환, 보통 /v1로 끝남)</span>
                <input value={draft.baseUrl} required onChange={(e) => set({ baseUrl: e.target.value })} placeholder={DEFAULT_LOCAL_BASE_URL} />
              </label>
            )}
            <label className="field">
              <span>모델{local ? "" : " (비우면 CLI 기본값)"}</span>
              <input value={draft.model} maxLength={100} required={local} list={test?.models?.length ? modelsId : undefined}
                onChange={(e) => set({ model: e.target.value })} placeholder={local ? "예: llama3" : "예: haiku, opus, gpt-5-codex"} />
              {test?.models?.length ? (
                <datalist id={modelsId}>{test.models.map((m) => <option key={m} value={m} />)}</datalist>
              ) : null}
            </label>
            {test && (
              <p className={`test-result ${test.status.state === "ok" ? "ok" : "bad"}`} role="status">
                {statusLabel(test.status)}{test.status.state !== "ok" ? ` — ${test.status.hint}` : ""}
                {test.models?.length ? ` · 모델 ${test.models.length}개 (모델 칸에서 선택)` : ""}
              </p>
            )}
            {error && <p className="error" role="alert">{error}</p>}
            <div className="agent-form-actions">
              <button type="button" disabled={busy} onClick={runTest}>연결 테스트</button>
              <span className="spacer" />
              <button type="button" disabled={busy} onClick={() => setEditing(null)}>취소</button>
              <button type="submit" className="primary" disabled={busy}>저장</button>
            </div>
          </form>
        )}
        {editing === null && error && <p className="error" role="alert">{error}</p>}
      </div>
    </dialog>
  );
}
