import type { AgentConfig, AgentInfo, AgentStatus, CreateSessionInput, FollowupInput, SessionMeta } from "../server/types.ts";
import type { RoundsChoice } from "./components/RoundsSelect.tsx";

export type { AgentInfo };

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export const fetchAgents = () => fetch("/api/agents").then((r) => json<AgentInfo[]>(r));
const postJson = (url: string, body?: unknown, method = "POST") =>
  fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
export const refreshAgents = () => postJson("/api/agents/refresh").then((r) => json<AgentInfo[]>(r));
export const addAgent = (raw: unknown) => postJson("/api/agents", raw).then((r) => json<AgentConfig>(r));
export const updateAgent = (id: string, patch: unknown) => postJson(`/api/agents/${encodeURIComponent(id)}`, patch, "PATCH").then((r) => json<AgentConfig>(r));
export const testAgent = (raw: unknown) => postJson("/api/agents/test", raw).then((r) => json<{ status: AgentStatus; models?: string[] }>(r));
export const listSessions = () => fetch("/api/sessions").then((r) => json<SessionMeta[]>(r));
/** 라운드는 숫자 또는 합의 모드 중 하나 (합의 모드면 서버가 상한을 정한다) */
type WithRounds<T> = Omit<T, "rounds" | "untilConsensus"> & RoundsChoice;
export const createSession = (input: WithRounds<CreateSessionInput>) =>
  fetch("/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) =>
    json<{ id: string }>(r),
  );
export const followupSession = (id: string, input: WithRounds<FollowupInput>) =>
  fetch(`/api/sessions/${id}/followups`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) =>
    json<{ id: string }>(r),
  );
export const retrySession = (id: string, mode: "resume" | "conclude") =>
  postJson(`/api/sessions/${id}/retry`, { mode }).then((r) => json<{ id: string }>(r));
export const concludeSession = (id: string) =>
  fetch(`/api/sessions/${id}/conclude`, { method: "POST" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
export const stopSession = (id: string) => fetch(`/api/sessions/${id}/stop`, { method: "POST" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
