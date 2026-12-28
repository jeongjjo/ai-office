import type { AgentConfig, AgentInfo, AgentStatus, ApplyPreview, ChangesView, ChecksPreview, CreateSessionInput, EvidenceSnippet, FollowupInput, SessionMeta } from "../server/types.ts";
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
type WithRounds<T> = Omit<T, "rounds" | "untilConsensus" | "confirmEachRound"> & RoundsChoice;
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
/** round = 화면이 본 멈춤 라운드 (서버가 지금 멈춘 라운드와 다르면 409) */
export const nextRound = (id: string, round: number) =>
  postJson(`/api/sessions/${id}/next-round`, { round }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
export const concludeSession = (id: string) =>
  fetch(`/api/sessions/${id}/conclude`, { method: "POST" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
export const sendDirective = (id: string, text: string) =>
  postJson(`/api/sessions/${id}/directive`, { text }).then((r) => json<{ pending: number }>(r));
export const stopSession = (id: string) => fetch(`/api/sessions/${id}/stop`, { method: "POST" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
/** 보관·꺼내기 */
export const archiveSession = (id: string, archived: boolean) =>
  postJson(`/api/sessions/${encodeURIComponent(id)}`, { archived }, "PATCH").then((r) => json<SessionMeta>(r));
/** 완전 삭제. 본문 없이 보낸다 (content-type: json + 빈 본문은 Fastify가 400으로 거절) */
export const deleteSession = (id: string) =>
  fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) => json<{ ok: true }>(r)).then(() => undefined);
/** 근거 링크 조각. 실패하면 서버 오류 메시지(참고 폴더 밖 경로·파일 없음 등)로 throw */
export function fetchEvidence(sessionId: string, ref: { path: string; start?: number; end?: number }): Promise<EvidenceSnippet> {
  const q = new URLSearchParams({ path: ref.path });
  if (ref.start !== undefined) q.set("start", String(ref.start));
  if (ref.end !== undefined) q.set("end", String(ref.end));
  return fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file?${q}`).then((r) => json<EvidenceSnippet>(r));
}

// ---- 실행 모드 ----
export interface ExecutionRequest { requirement: string; projectDir: string; implementer: string; reviewer: string; fromSessionId?: string }
export const createExecution = (input: ExecutionRequest) => postJson("/api/sessions", { mode: "execute", ...input }).then((r) => json<{ id: string }>(r));
/** 낡은 승인(409)이면 paths = 계획 뒤 바뀐 원본 경로 */
export class ApprovalError extends Error {
  constructor(message: string, readonly status: number, readonly paths: string[]) {
    super(message);
  }
}
export async function approvePlan(id: string, hashes: { planHash: string; baselineHash: string }): Promise<void> {
  const r = await postJson(`/api/sessions/${encodeURIComponent(id)}/plan/approve`, hashes);
  if (r.ok) return;
  const body = (await r.json().catch(() => ({}))) as { error?: string; paths?: string[] };
  throw new ApprovalError(body.error ?? `HTTP ${r.status}`, r.status, body.paths ?? []);
}
export const rejectPlan = (id: string) => postJson(`/api/sessions/${encodeURIComponent(id)}/plan/reject`).then((r) => json<{ ok: true }>(r)).then(() => undefined);
export const replanPlan = (id: string) => postJson(`/api/sessions/${encodeURIComponent(id)}/plan/replan`).then((r) => json<{ id: string }>(r));
const cq = (c: "a" | "b") => `?candidate=${c}`; // 후보는 항상 명시한다 (생략하면 서버가 최신 후보 b를 고른다)
export const fetchChanges = (id: string, candidate: "a" | "b") => fetch(`/api/sessions/${encodeURIComponent(id)}/changes${cq(candidate)}`).then((r) => json<ChangesView>(r));
export const discardExecution = (id: string) => postJson(`/api/sessions/${encodeURIComponent(id)}/discard`).then((r) => json<{ ok: true }>(r)).then(() => undefined);
// 원본 적용 (P3): 충돌·확인 누락은 서버 오류 메시지로 throw
export const fetchApplyPreview = (id: string, candidate: "a" | "b") => fetch(`/api/sessions/${encodeURIComponent(id)}/apply/preview${cq(candidate)}`).then((r) => json<ApplyPreview>(r));
export const applyExecution = (id: string, body: { changesHash: string; confirmOutOfPlan: boolean; confirmUntested: boolean; confirmFailedChecks: boolean; candidate: "a" | "b" }) =>
  postJson(`/api/sessions/${encodeURIComponent(id)}/apply`, body).then((r) => json<{ applied: number; skipped: number }>(r));
export interface RevertResult { restored: number; kept: { path: string; reason: string }[]; baselineTampered: string[] }
export const revertExecution = (id: string, startedAt: string) => postJson(`/api/sessions/${encodeURIComponent(id)}/revert`, { startedAt }).then((r) => json<RevertResult>(r));
// 테스트 실행 (P3 PR2b): 시작은 202 → 화면이 스트림을 다시 연다. 중지는 stopSession
export const fetchChecksPreview = (id: string, candidate: "a" | "b") => fetch(`/api/sessions/${encodeURIComponent(id)}/checks/preview${cq(candidate)}`).then((r) => json<ChecksPreview>(r));
export const startCheck = (id: string, body: { script: "typecheck" | "test"; checkHash: string; candidate: "a" | "b" }) =>
  postJson(`/api/sessions/${encodeURIComponent(id)}/checks`, body).then((r) => json<{ runId: string }>(r));
export const fetchCheckLog = (id: string, runId: string) =>
  fetch(`/api/sessions/${encodeURIComponent(id)}/checks/${encodeURIComponent(runId)}/log`).then((r) => json<{ size: number; truncated: boolean; text: string }>(r));
/** 수정 1회 (P3 PR3): 후보 a의 changesHash로 시작 → 202, 화면이 스트림을 다시 연다 */
export const startFix = (id: string, changesHash: string, runIds: string[]) => postJson(`/api/sessions/${encodeURIComponent(id)}/fix`, { changesHash, runIds }).then((r) => json<{ id: string }>(r));
