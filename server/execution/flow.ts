/**
 * 실행 모드 흐름: 계획(읽기 전용) → [사용자 승인: SessionManager.approve] → 사본 → 구현 → 고정 → 검토.
 * PR1 함수(scanSource·prepareWorkspace·buildRoleInput·freezeCandidate·sourceWarning·parseReview)는 호출만 한다.
 * 구현자는 resume 폴백도 재실행도 하지 않는다(실패·중지면 사본과 부분 diff를 남기고 끝).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, AgentConfig, ChangesView, Participant, SessionEvent, SessionMeta, SessionStatus, StoredEvent } from "../types.ts";
import { runTurn, type TurnResult } from "../orchestrator/turn.ts";
import { planHashOf, type Approval } from "./approval.ts";
import { readApplyState } from "./apply.ts";
import { freezeCandidate, rescanChangesHash, sourceWarning, type FrozenCandidate } from "./changes.ts";
import { scanSource } from "./manifest.ts";
import { buildRoleInput, parseReview } from "./policy.ts";
import { buildImplementPrompt, buildPlanPrompt, buildReviewPrompt, reviewTruncated, expectedFiles, IMPLEMENTER_SYSTEM, isOutOfPlan, missingSections, PLANNER_SYSTEM, REVIEWER_SYSTEM } from "./prompts.ts";
import { executionPaths, readRunJson } from "./storage.ts";
import { prepareWorkspace } from "./workspace.ts";

export const CANDIDATES = ["a", "b"] as const;
export type CandidateName = (typeof CANDIDATES)[number];

/** 후보를 고르지 않았을 때: b가 고정됐고 부분이 아니면 b, 아니면 a */
export function defaultCandidate(events: readonly StoredEvent[]): CandidateName {
  const b = events.findLast((e) => e.type === "changes_ready" && e.candidate === "b");
  return b?.type === "changes_ready" && !b.partial ? "b" : "a";
}
export const DEFAULT_IMPLEMENT_TIMEOUT_MS = 30 * 60_000;
/** 발언 라운드 번호: 화면이 단계 이름으로 바꿔 보인다 */
export const ROUND = { plan: 1, implement: 2, review: 3 } as const;

export interface FlowIO { signal: AbortSignal; emit: (e: SessionEvent) => void }
interface FlowBase {
  id: string;
  root: string; // 외부 저장 루트 (resolveStorageRoot 결과)
  projectDir: string; // 원본 실경로
  requirement: string;
  conclusion?: string; // 토론 결론 (계획·구현·검토 모두 같은 값)
  participants: Participant[]; // [구현자(proposer), 검토자(critic)]
  adapters: Record<string, AgentAdapter>;
  configs: AgentConfig[];
  timeoutMs: number; // 계획·검토 턴
}

type Result = { status: SessionStatus };

const failText = (r: Exclude<TurnResult, { kind: "ok" }>, timeoutMs: number) =>
  r.kind === "timeout" ? `응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)` : r.kind === "error" ? r.message : "중지됨";
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 계획 작성: 원본을 앞뒤로 스캔해 계획 중 원본이 바뀌면 실패. 성공하면 awaiting_approval */
export async function runPlanning(c: FlowBase & { workspaceDir: string; topic: string }, io: FlowIO): Promise<Result> {
  const { emit, signal } = io;
  const [planner] = c.participants as [Participant];
  emit({ type: "session_start", topic: c.topic, participants: c.participants, rounds: 1, referenceDir: c.projectDir, mode: "execute" });
  emit({ type: "phase", phase: "planning" });
  try {
    const before = scanSource(c.projectDir);
    emit({ type: "turn_start", slotId: planner.slotId, agentId: planner.agentId, round: ROUND.plan, role: planner.role });
    // 계획은 토론 모드 읽기 전용 실행(참고 폴더 = 원본). 정책 함수는 실행 역할(구현·검토) 입력만 만든다
    const r = await runTurn({
      adapter: c.adapters[planner.agentId], agentId: planner.agentId, slotId: planner.slotId, signal, timeoutMs: c.timeoutMs, emit,
      input: (s) => ({
        prompt: buildPlanPrompt(c.requirement, c.conclusion), systemPrompt: PLANNER_SYSTEM, cwd: c.workspaceDir, referenceDir: c.projectDir,
        threadScope: c.id, mode: "discuss", signal: s,
      }),
    });
    if (r.kind === "aborted") return { status: "stopped" };
    if (r.kind !== "ok" || !r.text.trim()) {
      emit({ type: "error", slotId: planner.slotId, message: `${planner.label}: ${r.kind === "ok" ? "빈 계획" : failText(r, c.timeoutMs)}` });
      return { status: "failed" };
    }
    emit({ type: "turn_end", slotId: planner.slotId, round: ROUND.plan, text: r.text });
    const after = scanSource(c.projectDir);
    if (after.baselineHash !== before.baselineHash) {
      emit({ type: "error", message: "계획을 쓰는 동안 원본이 바뀌었습니다. 다시 계획하세요" });
      return { status: "failed" };
    }
    const paths = executionPaths(c.root, c.id);
    mkdirSync(paths.run, { recursive: true });
    writeFileSync(join(paths.run, "plan.md"), r.text);
    // 승인 때 바뀐 경로를 알려 주려고만 쓴다 (판정은 해시)
    writeFileSync(paths.integrity, JSON.stringify(after.integrityEntries));
    emit({
      type: "plan_ready", planHash: planHashOf(r.text), baselineHash: after.baselineHash, fileCount: after.fileCount, byteCount: after.byteCount,
      excluded: after.excluded, missingSections: missingSections(r.text), expectedFiles: expectedFiles(r.text),
    });
    emit({ type: "phase", phase: "plan_approval" });
    return { status: "awaiting_approval" };
  } catch (e) {
    emit({ type: "error", message: `계획 실패: ${msg(e)}` });
    return { status: "failed" };
  }
}

/** 고정 결과를 외부 기록에 남기고 changes_ready를 낸다 */
function recordCandidate(c: FlowBase, frozen: FrozenCandidate, expected: string[], emit: FlowIO["emit"], partial: boolean, candidate: CandidateName) {
  const dir = executionPaths(c.root, c.id).candidate(candidate);
  mkdirSync(dir, { recursive: true });
  const files = frozen.files.map((f) => ({ ...f, outOfPlan: isOutOfPlan(f.path, expected) }));
  let warning: string | undefined;
  try {
    warning = sourceWarning(frozen.ws);
  } catch (e) {
    // 원본이 옮겨졌거나 권한이 없어져도 이미 고정한 결과는 남긴다 (diff·폐기를 쓸 수 있게)
    warning = `원본을 다시 확인하지 못했다: ${msg(e)}`;
  }
  writeFileSync(join(dir, "changes.json"), JSON.stringify({ changesHash: frozen.changesHash, changes: frozen.changes, files, partial, patchSkipped: frozen.patchSkipped, ...(warning ? { sourceWarning: warning } : {}) }));
  writeFileSync(join(dir, "changes.patch"), frozen.patch); // diff는 표시용이라 git apply가 거부한다
  const count = (t: string) => frozen.changes.filter((x) => x.type === t).length;
  emit({
    type: "changes_ready", candidate, changesHash: frozen.changesHash, added: count("added"), modified: count("modified"), deleted: count("deleted"),
    outOfPlan: files.filter((f) => f.outOfPlan).map((f) => f.path), ...(partial ? { partial: true as const } : {}), ...(warning ? { sourceWarning: warning } : {}),
  });
}

/** 승인 뒤: 사본 → 구현 → 고정 → 검토. 검토 실패는 done + review_end(ok:false) */
export async function runImplementation(c: FlowBase & { approval: Approval; plan: string; implementTimeoutMs: number }, io: FlowIO): Promise<Result> {
  const { emit, signal } = io;
  const [impl, reviewer] = c.participants as [Participant, Participant];
  const cfg = (id: string) => c.configs.find((x) => x.id === id) ?? { adapter: "unknown" as never };
  const expected = expectedFiles(c.plan);
  const candidate: CandidateName = "a"; // 첫 구현은 항상 a (b는 수정 1회가 만든다)
  try {
    emit({ type: "phase", phase: "preparing" });
    // 사본 검증 중 원본 변경이면 StaleApprovalError: 구현자는 띄우지 않는다
    const ws = prepareWorkspace(c.approval, c.plan, c.root, candidate);
    emit({ type: "workspace_ready", candidate, fileCount: c.approval.copyEntries.filter((e) => e.kind === "file").length });
    if (signal.aborted) return { status: "stopped" };
    emit({ type: "phase", phase: "implementing" });
    emit({ type: "turn_start", slotId: impl.slotId, agentId: impl.agentId, round: ROUND.implement, role: impl.role });
    const r = await runTurn({
      adapter: c.adapters[impl.agentId], agentId: impl.agentId, slotId: impl.slotId, signal, timeoutMs: c.implementTimeoutMs, emit,
      input: (s) => buildRoleInput({ role: "implementer", agent: cfg(impl.agentId), prompt: buildImplementPrompt(c.requirement, c.plan, c.conclusion), systemPrompt: IMPLEMENTER_SYSTEM, signal: s, workspace: ws }),
    });
    // 성공·실패 모두 지금 사본을 고정해 남긴다 (실패·중지면 부분 diff)
    // 중지·타임아웃이어도 runTurn은 CLI가 끝난 뒤에 돌아온다 → 고정 뒤 쓰기(거짓 변조)가 없다
    const frozen = freezeCandidate(ws);
    recordCandidate(c, frozen, expected, emit, r.kind !== "ok", candidate);
    if (r.kind === "aborted") return { status: "stopped" };
    if (r.kind !== "ok") {
      emit({ type: "error", slotId: impl.slotId, message: `${impl.label}: ${failText(r, c.implementTimeoutMs)} (사본과 부분 diff는 남겨 둠)` });
      return { status: "failed" };
    }
    emit({ type: "turn_end", slotId: impl.slotId, round: ROUND.implement, text: r.text });

    emit({ type: "phase", phase: "reviewing" });
    emit({ type: "turn_start", slotId: reviewer.slotId, agentId: reviewer.agentId, round: ROUND.review, role: reviewer.role });
    const rv = await runTurn({
      adapter: c.adapters[reviewer.agentId], agentId: reviewer.agentId, slotId: reviewer.slotId, signal, timeoutMs: c.timeoutMs, emit,
      input: (s) => buildRoleInput({ role: "reviewer", agent: cfg(reviewer.agentId), prompt: buildReviewPrompt(c.requirement, c.plan, frozen.diff, frozen.files, c.conclusion), systemPrompt: REVIEWER_SYSTEM, signal: s, candidate: frozen }),
    }).catch((e): TurnResult => ({ kind: "error", message: msg(e) }));
    if (rv.kind === "aborted") return { status: "stopped" };
    if (rv.kind === "ok" && rv.text.trim()) {
      writeFileSync(join(executionPaths(c.root, c.id).candidate(candidate), "review.md"), rv.text);
      emit({ type: "turn_end", slotId: reviewer.slotId, round: ROUND.review, text: rv.text });
      // diff가 잘렸거나 파일 diff가 생략됐으면 전체를 본 리뷰가 아니다 → 부분 리뷰 ("지적 없음"으로 보이지 않게)
      emit({ type: "review_end", candidate, changesHash: frozen.changesHash, ok: true, text: rv.text, ...(reviewTruncated(frozen.diff) || frozen.files.some((f) => f.omitted) ? { partial: true as const } : {}) });
    } else {
      emit({ type: "error", slotId: reviewer.slotId, message: `${reviewer.label}: 검토 실패 — ${rv.kind === "ok" ? "빈 응답" : failText(rv, c.timeoutMs)} (리뷰 없음)` });
      emit({ type: "review_end", candidate, changesHash: frozen.changesHash, ok: false });
    }
    emit({ type: "phase", phase: "apply_approval" });
    return { status: "done" };
  } catch (e) {
    emit({ type: "error", message: `실행 실패: ${msg(e)}` });
    emit({ type: "phase", phase: "failed" });
    return { status: "failed" };
  }
}

/** 마지막 plan_ready와 그 앞의 계획 원문 (승인 때 planHash 재계산용). 없으면 null */
export function planOf(events: readonly StoredEvent[]): { plan: string; ready: Extract<StoredEvent, { type: "plan_ready" }>; approved: boolean } | null {
  const i = events.findLastIndex((e) => e.type === "plan_ready");
  if (i < 0) return null;
  const turn = events.slice(0, i).findLast((e) => e.type === "turn_end" && e.round === ROUND.plan);
  if (turn?.type !== "turn_end") return null;
  return { plan: turn.text, ready: events[i] as Extract<StoredEvent, { type: "plan_ready" }>, approved: events.slice(i).some((e) => e.type === "approved") };
}

export { readRunJson, RunRecordError } from "./storage.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const FILE_TYPES = ["added", "modified", "deleted"];
/** changes.json: 화면이 바로 쓰는 필드만 확인 (patchSkipped는 옛 기록에 없다) */
export const isSavedChanges = (v: unknown) =>
  isObj(v) && typeof v.changesHash === "string" && Array.isArray(v.files) &&
  v.files.every((f) => isObj(f) && typeof f.path === "string" && typeof f.diff === "string" && FILE_TYPES.includes(f.type as string)) &&
  (v.patchSkipped === undefined || (Array.isArray(v.patchSkipped) && v.patchSkipped.every((s) => isObj(s) && typeof s.path === "string" && typeof s.reason === "string")));
/** integrity.json: 경로·해시가 있는 항목 배열 */
export const isIntegrityList = (v: unknown) => Array.isArray(v) && v.every((e) => isObj(e) && typeof e.path === "string" && typeof e.hash === "string");

export const isDiscarded = (events: readonly StoredEvent[]) => events.some((e) => e.type === "phase" && e.phase === "discarded");

/** GET /changes: 저장된 고정 결과 + 지금 사본 재스캔(변조 판정, 재시작 뒤에도 동작) + 리뷰 상태 */
export function changesView(meta: SessionMeta, events: readonly StoredEvent[], candidate: CandidateName = defaultCandidate(events)): ChangesView | null {
  if (!meta.execution) return null;
  const paths = executionPaths(meta.execution.root, meta.id);
  const file = join(paths.candidate(candidate), "changes.json");
  if (!existsSync(file)) return null;
  const saved = readRunJson<{ changesHash: string; files: ChangesView["files"]; partial?: boolean; patchSkipped?: ChangesView["patchSkipped"]; sourceWarning?: string }>(file, isSavedChanges);
  const wsDir = paths.workspace(candidate);
  const discarded = isDiscarded(events) || !existsSync(wsDir);
  let currentHash: string | undefined;
  if (!discarded) {
    try { currentHash = rescanChangesHash(paths.baseline, wsDir); } catch { currentHash = "unreadable"; }
  }
  const tampered = currentHash !== undefined && currentHash !== saved.changesHash;
  const review = events.findLast((e) => e.type === "review_end" && e.candidate === candidate);
  let rv: ChangesView["review"] = { status: "none", findings: [], unparsed: [] };
  if (review?.type === "review_end" && review.ok && review.text !== undefined) {
    const parsed = parseReview(review.text);
    const status = review.changesHash !== (currentHash ?? saved.changesHash) ? "invalid" : !parsed.formatOk ? "unstructured" : review.partial ? "partial" : "ok";
    rv = { status, text: review.text, findings: parsed.findings, unparsed: parsed.unparsed };
  }
  const apply = readApplyState(paths.applyJournal, meta.execution.projectDir);
  return {
    ...(apply ? { apply } : {}),
    changesHash: saved.changesHash, ...(currentHash ? { currentHash } : {}), tampered, partial: !!saved.partial, files: saved.files, review: rv,
    ...(saved.patchSkipped ? { patchSkipped: saved.patchSkipped } : {}), ...(saved.sourceWarning ? { sourceWarning: saved.sourceWarning } : {}), discarded,
  };
}
