import type { AgentConfig, CreateSessionInput, FollowupInput, SessionMeta } from "../server/types.ts";

export type AgentInfo = AgentConfig & { available: boolean };

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export const fetchAgents = () => fetch("/api/agents").then((r) => json<AgentInfo[]>(r));
export const listSessions = () => fetch("/api/sessions").then((r) => json<SessionMeta[]>(r));
export const createSession = (input: CreateSessionInput) =>
  fetch("/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) =>
    json<{ id: string }>(r),
  );
export const followupSession = (id: string, input: FollowupInput) =>
  fetch(`/api/sessions/${id}/followups`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }).then((r) =>
    json<{ id: string }>(r),
  );
export const concludeSession = (id: string) =>
  fetch(`/api/sessions/${id}/conclude`, { method: "POST" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
export const stopSession = (id: string) => fetch(`/api/sessions/${id}/stop`, { method: "POST" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
