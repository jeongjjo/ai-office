import { realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import fastifyStatic from "@fastify/static";
import type { AgentInfo, CreateExecutionInput, CreateSessionInput, FollowupInput, ReferencePin, Role } from "./types.ts";
import { AgentInputError, type AgentRegistry } from "./agents/registry.ts";
import { codexReadLimitArgs } from "./agents/codexCli.ts";
import { usageOf } from "./agents/usage.ts";
import { ApplyInputError, ApplyPendingError, BusyError, ChecksDepsError, ChecksUnavailableError, ExecStateError, NotFoundError, RetryNotAllowedError, ShuttingDownError, type SessionManager } from "./sessionManager.ts";
import { ApplyStateError, ApplyStoppedError } from "./execution/apply.ts";
import { ApplyConflictError } from "./execution/applyCheck.ts";
import { InvalidTransitionError, StaleApprovalError } from "./execution/approval.ts";
import { CandidateRejectedError } from "./execution/changes.ts";
import { PolicyError } from "./execution/policy.ts";
import { WorkspaceOwnershipError } from "./execution/workspace.ts";
import { CheckCopyError } from "./execution/check/copy.ts";
import { CHECK_SCRIPTS, type CheckScript } from "./execution/check/status.ts";
import { TAIL_BYTES } from "./execution/check/run.ts";
import { executionPaths } from "./execution/storage.ts";
import { CANDIDATES, type CandidateName, changesView, RunRecordError } from "./execution/flow.ts";
import type { SessionStore } from "./store/sessionStore.ts";
import { MAX_PARTICIPANTS, MIN_PARTICIPANTS } from "./orchestrator/participants.ts";
import { MAX_CONSENSUS_ROUNDS, UNLIMITED_ROUNDS } from "./orchestrator/consensus.ts";
import { EvidenceError, parseEvidenceQuery, readEvidence } from "./evidence.ts";

const ROLES: Role[] = ["proposer", "critic", "free"];
const PING_MS = 15_000;

// 주제는 Claude 시스템 프롬프트(--append-system-prompt 인자)에 들어간다 → argv 한도(E2BIG)에 닿지 않게 상한
export const MAX_TOPIC_LENGTH = 4000;
/** 진행 중 지시 1건 상한 (턴 프롬프트 stdin으로만 간다) */
export const MAX_DIRECTIVE_LENGTH = 2000;
const ROUNDS_ERROR = "라운드는 1~5 사이 정수여야 합니다";
const validRounds = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 5;

/** 무제한·합의·라운드마다 확인이면 rounds 대신 상한(50·10·50)을 쓰고, 아니면 1~5 검증 */
function parseRounds(body: any): { rounds: number; untilConsensus?: true; confirmEachRound?: true } | string {
  if (body.untilConsensus !== undefined && typeof body.untilConsensus !== "boolean") return "untilConsensus는 true/false여야 합니다";
  if (body.unlimited !== undefined && typeof body.unlimited !== "boolean") return "unlimited는 true/false여야 합니다";
  if (body.confirmEachRound !== undefined && typeof body.confirmEachRound !== "boolean") return "confirmEachRound는 true/false여야 합니다";
  // 라운드마다 확인: 사용자가 라운드마다 정한다 (숨은 상한 50). 합의 판정과 섞지 않는다
  if (body.confirmEachRound) {
    if (body.untilConsensus || body.unlimited) return "라운드마다 확인은 합의·무제한 모드와 함께 쓸 수 없습니다";
    return { rounds: UNLIMITED_ROUNDS, confirmEachRound: true };
  }
  // 무제한: 합의하거나 결론 요청할 때까지 (숨은 상한 50)
  if (body.unlimited) return { rounds: UNLIMITED_ROUNDS, untilConsensus: true };
  if (body.untilConsensus) return { rounds: MAX_CONSENSUS_ROUNDS, untilConsensus: true };
  return validRounds(body.rounds) ? { rounds: body.rounds } : ROUNDS_ERROR;
}

function validateFollowup(body: any): FollowupInput | string {
  if (!body || typeof body !== "object") return "요청 본문이 없습니다";
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!question) return "질문을 입력하세요";
  const rounds = parseRounds(body);
  if (typeof rounds === "string") return rounds;
  return { question, ...rounds };
}

function validate(body: any, agents: AgentRegistry): CreateSessionInput | string {
  if (!body || typeof body !== "object") return "요청 본문이 없습니다";
  const topic = typeof body.topic === "string" ? body.topic.trim() : "";
  if (!topic) return "주제를 입력하세요";
  if (topic.length > MAX_TOPIC_LENGTH) return `주제는 ${MAX_TOPIC_LENGTH}자 이내로 입력하세요 (긴 자료는 참고 폴더로)`;
  const rounds = parseRounds(body);
  if (typeof rounds === "string") return rounds;
  if (body.independentFirst !== undefined && typeof body.independentFirst !== "boolean") return "independentFirst는 true/false여야 합니다";
  const ps = body.participants;
  if (!Array.isArray(ps) || ps.length < MIN_PARTICIPANTS || ps.length > MAX_PARTICIPANTS) {
    return `참가자는 ${MIN_PARTICIPANTS}~${MAX_PARTICIPANTS}명이어야 합니다`;
  }
  for (const p of ps) {
    const cfg = agents.get(p?.agentId);
    if (!cfg) return `등록되지 않은 에이전트: ${p?.agentId}`;
    if (cfg.hidden) return `숨긴 에이전트는 새 회의에 넣을 수 없습니다: ${cfg.displayName}`;
    if (!ROLES.includes(p.role)) return `잘못된 역할: ${p.role}`;
  }
  let referenceDir: string | undefined;
  let referencePin: ReferencePin | undefined;
  if (body.referenceDir !== undefined && body.referenceDir !== "") {
    if (typeof body.referenceDir !== "string" || !isAbsolute(body.referenceDir.trim())) return "참고 폴더는 절대경로여야 합니다";
    referenceDir = resolve(body.referenceDir.trim());
    try {
      const realPath = realpathSync(referenceDir);
      const st = statSync(realPath);
      if (!st.isDirectory()) return "참고 폴더가 디렉터리가 아닙니다";
      // 근거 링크 경계를 지금 폴더로 고정 (나중에 경로가 다른 폴더를 가리키게 바뀌어도 그 폴더는 안 읽음)
      referencePin = { realPath, dev: st.dev, ino: st.ino };
    } catch {
      return "참고 폴더가 존재하지 않습니다";
    }
  }
  const noFiles = referenceDir && ps.map((p: any) => agents.get(p.agentId)!).find((c: { id: string }) => !agents.capabilities(c.id).readFiles);
  if (noFiles) return `로컬 LLM은 참고 폴더를 읽을 수 없습니다: ${noFiles.displayName}`;
  if (referenceDir && ps.some((p: any) => agents.get(p.agentId)!.adapter === "codex-cli")) {
    try {
      codexReadLimitArgs(referenceDir);
    } catch {
      return "Codex가 참여하면 참고 폴더로 홈 폴더(또는 그 상위)를 쓸 수 없습니다 (읽기 범위를 제한할 수 없음)";
    }
  }
  return {
    topic, ...rounds, participants: ps.map((p: any) => ({ agentId: p.agentId, role: p.role })),
    ...(referenceDir ? { referenceDir, referencePin } : {}),
    ...(body.independentFirst ? { independentFirst: true } : {}),
  };
}

/** 실행 모드 시작 입력. body의 writable 등 다른 필드는 읽지 않는다(권한은 정책이 정함). 저장 위치 겹침은 매니저가 검사 */
async function validateExecution(body: any, agents: AgentRegistry, store: SessionStore): Promise<CreateExecutionInput | string> {
  const requirement = typeof body.requirement === "string" ? body.requirement.trim() : "";
  if (requirement.length > MAX_TOPIC_LENGTH) return `요구사항은 ${MAX_TOPIC_LENGTH}자 이내로 입력하세요`;
  let conclusion: string | undefined;
  let fromSessionId: string | undefined;
  if (body.fromSessionId !== undefined && body.fromSessionId !== "") {
    if (typeof body.fromSessionId !== "string") return "fromSessionId가 올바르지 않습니다";
    const from = await store.get(body.fromSessionId);
    const last = from?.events.findLast((e) => e.type === "session_end" && e.result !== undefined);
    if (last?.type !== "session_end" || !last.result) return "선택한 토론 세션에 결론이 없습니다";
    conclusion = last.result;
    fromSessionId = body.fromSessionId;
  }
  if (!requirement && !conclusion) return "요구사항을 입력하거나 토론 결론을 고르세요";
  if (typeof body.projectDir !== "string" || !isAbsolute(body.projectDir.trim())) return "프로젝트 폴더는 절대경로여야 합니다";
  const projectDir = resolve(body.projectDir.trim());
  try {
    if (!statSync(realpathSync(projectDir)).isDirectory()) return "프로젝트 폴더가 디렉터리가 아닙니다";
  } catch {
    return "프로젝트 폴더가 존재하지 않습니다";
  }
  const impl = agents.get(body.implementer);
  const rev = agents.get(body.reviewer);
  if (!impl || !rev) return `등록되지 않은 에이전트: ${!impl ? body.implementer : body.reviewer}`;
  if (impl.hidden || rev.hidden) return "숨긴 에이전트는 쓸 수 없습니다";
  if (impl.adapter !== "claude-cli") return "구현자는 Claude CLI만 쓸 수 있습니다";
  if (rev.adapter !== "claude-cli" && rev.adapter !== "codex-cli") return "검토자는 파일을 읽을 수 있는 CLI(Claude·Codex)여야 합니다";
  return { requirement, projectDir, implementer: impl.id, reviewer: rev.id, ...(conclusion ? { conclusion, fromSessionId } : {}) };
}

/** 실행 모드 정책·상태 예외 → 409 (그 밖은 null) */
function execConflict(reply: any, e: unknown) {
  if (e instanceof StaleApprovalError) return reply.code(409).send({ error: e.message, paths: e.paths });
  if (e instanceof ApplyConflictError) return reply.code(409).send({ error: e.message, conflicts: e.conflicts });
  if (e instanceof ApplyStateError) return reply.code(409).send({ error: e.message });
  if (e instanceof BusyError || e instanceof ExecStateError || e instanceof PolicyError || e instanceof CandidateRejectedError || e instanceof InvalidTransitionError) {
    return reply.code(409).send({ error: e.message });
  }
  return null;
}

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Host 헤더(hostname[:port])가 로컬 주소인지 */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const m = host.toLowerCase().match(/^(\[[^\]]+\]|[^:]+)(?::\d+)?$/);
  return !!m && LOCAL_HOSTNAMES.has(m[1]);
}
function isLocalOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && isLocalHost(u.host);
  } catch {
    return false; // "null"(샌드박스 iframe·file:) 등
  }
}

export function buildApp(deps: {
  manager: SessionManager;
  store: SessionStore;
  agents: AgentRegistry;
  webDist?: string;
}): FastifyInstance {
  const app = Fastify({ logger: false });
  const { manager, store, agents } = deps;

  const agentList = (): AgentInfo[] =>
    agents.configs().map((c) => {
      const status = agents.status(c.id) ?? { state: "error", hint: "확인 전" };
      const usage = c.adapter === "claude-cli" ? usageOf("claude") : c.adapter === "codex-cli" ? usageOf("codex") : undefined;
      return { ...c, status, available: status.state === "ok", capabilities: agents.capabilities(c.id), usage };
    });
  /** 참가 에이전트를 지금 다시 확인한다 (로그아웃·서버 꺼짐을 회의 시작 전에 잡는다). 문제가 있으면 메시지. */
  const recheck = async (ids: string[]): Promise<string | null> => {
    const unique = [...new Set(ids)];
    await agents.refresh(unique);
    for (const id of unique) {
      const s = agents.status(id);
      if (s?.state !== "ok") return `${agents.get(id)?.displayName ?? id}: ${s ? s.hint : "상태 확인 실패"}`;
    }
    return null;
  };
  const agentError = (reply: any, e: unknown) =>
    e instanceof AgentInputError ? reply.code(400).send({ error: e.message }) : reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });

  // DNS 리바인딩 방지: 127.0.0.1 바인딩만으로는 외부 사이트가 자기 도메인을 127.0.0.1로 돌려 동일 출처 요청을
  // 보낼 수 있다 → Host·Origin이 로컬일 때만 받는다. Vite 프록시는 Host(localhost:5173)를 그대로 넘긴다.
  app.addHook("onRequest", async (req, reply) => {
    if (!isLocalHost(req.headers.host) || (req.headers.origin !== undefined && !isLocalOrigin(req.headers.origin))) {
      return reply.code(403).send({ error: "로컬 접속만 허용됩니다" });
    }
  });

  app.get("/api/agents", async () => agentList());
  app.post("/api/agents/refresh", async () => {
    await agents.refresh();
    return agentList();
  });
  app.post("/api/agents/test", async (req, reply) => {
    try {
      return await agents.test(req.body);
    } catch (e) {
      return agentError(reply, e);
    }
  });
  app.post("/api/agents", async (req, reply) => {
    try {
      return await agents.add(req.body);
    } catch (e) {
      return agentError(reply, e);
    }
  });
  app.patch<{ Params: { id: string } }>("/api/agents/:id", async (req, reply) => {
    try {
      return await agents.update(req.params.id, req.body);
    } catch (e) {
      return agentError(reply, e);
    }
  });

  app.post("/api/sessions", async (req, reply) => {
    if ((req.body as any)?.mode === "execute") {
      const input = await validateExecution(req.body, agents, store);
      if (typeof input === "string") return reply.code(400).send({ error: input });
      const down = await recheck([input.implementer, input.reviewer]);
      if (down) return reply.code(400).send({ error: down });
      try {
        return await manager.startExecution(input);
      } catch (e) {
        if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
        if (e instanceof BusyError) return reply.code(409).send({ error: e.message });
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    }
    const input = validate(req.body, agents);
    if (typeof input === "string") return reply.code(400).send({ error: input });
    const down = await recheck(input.participants.map((p) => p.agentId));
    if (down) return reply.code(400).send({ error: down });
    try {
      return await manager.start(input);
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof BusyError) return reply.code(409).send({ error: e.message });
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/retry", async (req, reply) => {
    const mode = (req.body as { mode?: unknown } | undefined)?.mode;
    if (mode !== "resume" && mode !== "conclude") return reply.code(400).send({ error: "mode는 resume 또는 conclude여야 합니다" });
    const rec = await store.get(req.params.id);
    if (!rec) return reply.code(404).send({ error: "세션 없음" });
    if (rec.meta.mode === "execute") return reply.code(409).send({ error: "실행 세션은 재시도할 수 없습니다" });
    if (rec.meta.status !== "failed" && rec.meta.status !== "interrupted" && rec.meta.status !== "running") {
      return reply.code(400).send({ error: "실패하거나 중단된 세션만 재시도할 수 있습니다" });
    }
    const missing = rec.meta.participants.find((p) => !agents.get(p.agentId));
    if (missing) return reply.code(400).send({ error: `등록되지 않은 에이전트: ${missing.agentId}` });
    // 재시도 전 연결 재확인: 끊긴 원인이 그대로면 바로 안내한다
    const down = await recheck(rec.meta.participants.map((p) => p.agentId));
    if (down) return reply.code(400).send({ error: down });
    try {
      return await manager.retry(req.params.id, mode);
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof BusyError || e instanceof ExecStateError) return reply.code(409).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      if (e instanceof RetryNotAllowedError) return reply.code(400).send({ error: e.message });
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/followups", async (req, reply) => {
    const input = validateFollowup(req.body);
    if (typeof input === "string") return reply.code(400).send({ error: input });
    const rec = await store.get(req.params.id);
    if (!rec) return reply.code(404).send({ error: "세션 없음" });
    if (rec.meta.mode === "execute") return reply.code(409).send({ error: "실행 세션에는 후속 질문을 보낼 수 없습니다" });
    const missing = rec.meta.participants.find((p) => !agents.get(p.agentId));
    if (missing) return reply.code(400).send({ error: `등록되지 않은 에이전트: ${missing.agentId}` });
    const down = await recheck(rec.meta.participants.map((p) => p.agentId));
    if (down) return reply.code(400).send({ error: down });
    try {
      return await manager.continue(req.params.id, input);
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof BusyError || e instanceof ExecStateError) return reply.code(409).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ---- 실행 모드 ----
  app.post<{ Params: { id: string }; Body: { planHash?: unknown; baselineHash?: unknown } }>("/api/sessions/:id/plan/approve", async (req, reply) => {
    const { planHash, baselineHash } = req.body ?? {};
    if (typeof planHash !== "string" || typeof baselineHash !== "string") return reply.code(400).send({ error: "planHash·baselineHash(화면에 보인 값)가 필요합니다" });
    try {
      return await manager.approve(req.params.id, { planHash, baselineHash });
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      if (e instanceof RunRecordError) return reply.code(500).send({ error: e.message });
      return execConflict(reply, e) ?? reply.code(500).send({ error: `승인을 저장하지 못했습니다 (${e instanceof Error ? e.message : String(e)})` });
    }
  });

  // 다시 계획: 저장된 입력으로 새 세션을 만든 뒤 기존 계획 거부 (CLI 상태를 먼저 확인해 새 계획이 바로 실패하지 않게)
  app.post<{ Params: { id: string } }>("/api/sessions/:id/plan/replan", async (req, reply) => {
    const rec = await store.get(req.params.id);
    if (!rec) return reply.code(404).send({ error: "세션을 찾을 수 없습니다" });
    const down = await recheck(rec.meta.participants.map((p) => p.agentId));
    if (down) return reply.code(400).send({ error: down });
    try {
      return await manager.replan(req.params.id);
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      return execConflict(reply, e) ?? reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/plan/reject", async (req, reply) => {
    try {
      await manager.reject(req.params.id);
      return { ok: true };
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      return execConflict(reply, e) ?? reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  /** 후보 이름 (생략 = undefined → 기본 후보, 잘못됨 = null → 400) */
  const candidateOf = (v: unknown): CandidateName | undefined | null => (v === undefined ? undefined : CANDIDATES.includes(v as CandidateName) ? (v as CandidateName) : null);
  const BAD_CANDIDATE = { error: `candidate는 ${CANDIDATES.join(" 또는 ")}여야 합니다` };

  app.get<{ Params: { id: string }; Querystring: { candidate?: string } }>("/api/sessions/:id/changes", async (req, reply) => {
    const candidate = candidateOf(req.query.candidate);
    if (candidate === null) return reply.code(400).send(BAD_CANDIDATE);
    const rec = await store.get(req.params.id);
    if (!rec) return reply.code(404).send({ error: "세션 없음" });
    let view: ReturnType<typeof changesView>;
    try {
      view = changesView(rec.meta, rec.events, candidate);
    } catch (e) {
      if (e instanceof RunRecordError) return reply.code(500).send({ error: e.message });
      throw e;
    }
    return view ?? reply.code(404).send({ error: "diff 없음 (변경을 고정하기 전에 끝났습니다)" });
  });

  // ---- 원본 적용 (P3 PR1, implementation-mode §5·§8) ----
  const execError = (reply: FastifyReply, e: unknown) => {
    if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
    if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
    if (e instanceof ApplyInputError) return reply.code(400).send({ error: e.message });
    if (e instanceof RunRecordError) return reply.code(500).send({ error: e.message });
    // 쓰는 중 멈춤: 원본 일부가 바뀌었을 수 있다 → 경로와 함께 되돌리기 안내
    if (e instanceof ApplyStoppedError) return reply.code(500).send({ error: e.message, path: e.path });
    if (e instanceof ChecksUnavailableError) return reply.code(503).send({ error: e.message });
    if (e instanceof ChecksDepsError) return reply.code(409).send({ error: e.message, reasons: e.reasons });
    if (e instanceof CheckCopyError) return reply.code(409).send({ error: e.message });
    return execConflict(reply, e) ?? reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });
  };

  app.get<{ Params: { id: string }; Querystring: { candidate?: string } }>("/api/sessions/:id/apply/preview", async (req, reply) => {
    const candidate = candidateOf(req.query.candidate);
    if (candidate === null) return reply.code(400).send(BAD_CANDIDATE);
    try {
      return await manager.applyPreview(req.params.id, candidate);
    } catch (e) {
      return execError(reply, e);
    }
  });

  app.post<{ Params: { id: string }; Body: { changesHash?: unknown; confirmOutOfPlan?: unknown; confirmUntested?: unknown; confirmFailedChecks?: unknown; candidate?: unknown } }>("/api/sessions/:id/apply", async (req, reply) => {
    const { changesHash, confirmOutOfPlan, confirmUntested, confirmFailedChecks } = req.body ?? {};
    if (typeof changesHash !== "string") return reply.code(400).send({ error: "changesHash(화면에 보인 값)가 필요합니다" });
    const candidate = candidateOf(req.body?.candidate);
    if (candidate === null) return reply.code(400).send(BAD_CANDIDATE);
    try {
      return await manager.apply(req.params.id, { changesHash, confirmOutOfPlan: confirmOutOfPlan === true, confirmUntested: confirmUntested === true, confirmFailedChecks: confirmFailedChecks === true, candidate });
    } catch (e) {
      return execError(reply, e);
    }
  });

  // ---- 테스트 실행 (P3 PR2b, implementation-mode §6·§8). 중지는 기존 /stop ----
  app.get<{ Params: { id: string }; Querystring: { candidate?: string } }>("/api/sessions/:id/checks/preview", async (req, reply) => {
    const candidate = candidateOf(req.query.candidate);
    if (candidate === null) return reply.code(400).send(BAD_CANDIDATE);
    try {
      return await manager.checksPreview(req.params.id, candidate);
    } catch (e) {
      return execError(reply, e);
    }
  });

  app.post<{ Params: { id: string }; Body: { script?: unknown; checkHash?: unknown; candidate?: unknown } }>("/api/sessions/:id/checks", async (req, reply) => {
    const { script, checkHash } = req.body ?? {};
    if (!CHECK_SCRIPTS.includes(script as CheckScript)) return reply.code(400).send({ error: "script는 typecheck 또는 test여야 합니다" });
    if (typeof checkHash !== "string") return reply.code(400).send({ error: "checkHash(화면에 보인 값)가 필요합니다" });
    const candidate = candidateOf(req.body?.candidate);
    if (candidate === null) return reply.code(400).send(BAD_CANDIDATE);
    try {
      return reply.code(202).send(await manager.startCheck(req.params.id, { script: script as CheckScript, checkHash, candidate }));
    } catch (e) {
      return execError(reply, e);
    }
  });

  // 수정 1회 (P3 PR3): 후보 a의 테스트 실패를 b에서 고친다. 화면은 SSE를 다시 연다
  app.post<{ Params: { id: string }; Body: { changesHash?: unknown; runIds?: unknown } }>("/api/sessions/:id/fix", async (req, reply) => {
    const changesHash = req.body?.changesHash;
    const runIds = req.body?.runIds;
    if (typeof changesHash !== "string") return reply.code(400).send({ error: "changesHash(화면에 보인 후보 a 값)가 필요합니다" });
    if (!Array.isArray(runIds) || !runIds.length || !runIds.every((r) => typeof r === "string")) return reply.code(400).send({ error: "runIds(확인한 실패 실행 목록)가 필요합니다" });
    try {
      return reply.code(202).send(await manager.startFix(req.params.id, { changesHash, runIds }));
    } catch (e) {
      return execError(reply, e);
    }
  });

  app.get<{ Params: { id: string; runId: string } }>("/api/sessions/:id/checks/:runId/log", async (req, reply) => {
    const rec = await store.get(req.params.id);
    const exec = rec?.meta.execution;
    if (!rec || !exec) return reply.code(404).send({ error: "세션 없음" });
    const start = /^[A-Za-z0-9_-]{1,64}$/.test(req.params.runId) ? rec.events.find((e) => e.type === "checks_start" && e.runId === req.params.runId) : undefined;
    if (start?.type !== "checks_start") return reply.code(404).send({ error: "테스트 실행 없음" });
    // 로그 위치는 그 실행의 후보 (지금 기본 후보가 아니라)
    const file = join(executionPaths(exec.root, req.params.id).candidate(start.candidate), "checks", `${req.params.runId}.log`);
    try {
      const fh = await open(file, "r");
      try {
        const { size } = await fh.stat();
        const len = Math.min(size, TAIL_BYTES);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        let i = 0;
        if (size > len) while (i < buf.length && (buf[i]! & 0xc0) === 0x80) i++; // 앞에서 잘린 UTF-8 이어지는 바이트
        return { size, truncated: size > len, text: buf.subarray(i).toString("utf8") };
      } finally {
        await fh.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ error: "로그 없음" });
      throw e;
    }
  });

  app.post<{ Params: { id: string }; Body: { startedAt?: unknown } }>("/api/sessions/:id/revert", async (req, reply) => {
    const startedAt = req.body?.startedAt;
    if (typeof startedAt !== "string") return reply.code(400).send({ error: "startedAt(화면에 보인 적용 기록)이 필요합니다" });
    try {
      return await manager.revert(req.params.id, startedAt);
    } catch (e) {
      return execError(reply, e);
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/discard", async (req, reply) => {
    try {
      await manager.discard(req.params.id);
      return { ok: true };
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      if (e instanceof WorkspaceOwnershipError) return reply.code(500).send({ error: e.message, path: e.path });
      return execConflict(reply, e) ?? reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/sessions", async () => store.list());

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const rec = await store.get(req.params.id);
    return rec ?? reply.code(404).send({ error: "세션 없음" });
  });

  // 보관: { archived: boolean } 만 받는다 (다른 메타는 이 경로로 못 바꿈)
  app.patch<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || typeof body.archived !== "boolean" || Object.keys(body).length !== 1) {
      return reply.code(400).send({ error: "archived(true/false)만 바꿀 수 있습니다" });
    }
    try {
      return await manager.archive(req.params.id, body.archived);
    } catch (e) {
      if (e instanceof BusyError) return reply.code(409).send({ error: "진행 중이거나 삭제 중인 세션입니다" });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      throw e;
    }
  });

  // 완전 삭제: 세션 기록·결론·작업 폴더·로컬 LLM 대화 기록 (CLI 자체 기록은 그대로)
  app.delete<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    try {
      await manager.delete(req.params.id);
      return { ok: true };
    } catch (e) {
      if (e instanceof BusyError) return reply.code(409).send({ error: "진행 중이거나 삭제 중인 세션은 지울 수 없습니다" });
      if (e instanceof ApplyPendingError) return reply.code(409).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      // 소유 표시가 맞지 않는 실행 사본: 자동으로 지우지 않는다 → 사용자가 확인하고 치운 뒤 다시 삭제
      if (e instanceof WorkspaceOwnershipError) return reply.code(500).send({ error: `${e.message} — 이 폴더를 확인해 직접 지운 뒤 다시 삭제하세요`, path: e.path });
      // 파일 일부를 지운 뒤 실패했을 수 있다 (deletePending이 남아 다시 삭제만 가능) → 할 일과 원인을 알려준다
      return reply.code(500).send({ error: `삭제를 끝내지 못했습니다. 다시 삭제하세요 (${e instanceof Error ? e.message : String(e)})` });
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/stop", async (req, reply) => {
    return manager.stop(req.params.id) ? { ok: true } : reply.code(404).send({ error: "실행 중인 세션이 아닙니다" });
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/conclude", async (req, reply) => {
    return manager.conclude(req.params.id) ? { ok: true } : reply.code(409).send({ error: "결론을 낼 수 있는 진행 중 세션이 아닙니다" });
  });

  app.post<{ Params: { id: string }; Body: { round?: unknown } }>("/api/sessions/:id/next-round", async (req, reply) => {
    const round = req.body?.round;
    if (!Number.isInteger(round) || (round as number) < 1) return reply.code(400).send({ error: "round(화면에서 본 멈춤 라운드)가 필요합니다" });
    return manager.nextRound(req.params.id, round as number)
      ? { ok: true }
      : reply.code(409).send({ error: "그 라운드에서 멈춘 세션이 아닙니다 (화면을 새로고침하세요)" });
  });

  app.post<{ Params: { id: string }; Body: { text?: unknown } }>("/api/sessions/:id/directive", async (req, reply) => {
    const raw = req.body?.text;
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) return reply.code(400).send({ error: "지시를 입력하세요" });
    if (text.length > MAX_DIRECTIVE_LENGTH) return reply.code(400).send({ error: `지시는 ${MAX_DIRECTIVE_LENGTH}자 이내로 입력하세요` });
    const pending = manager.addDirective(req.params.id, text);
    return pending === null ? reply.code(409).send({ error: "지시를 받을 수 있는 진행 중 세션이 아닙니다 (결론 정리 중이면 끝난 뒤 후속 질문으로)" }) : { pending };
  });

  // 근거 링크: 기준 폴더는 요청이 아니라 세션에 저장된 참고 폴더 (server/evidence.ts가 밖 경로 거부)
  app.get<{ Params: { id: string } }>("/api/sessions/:id/file", async (req, reply) => {
    const rec = await store.get(req.params.id);
    if (!rec) return reply.code(404).send({ error: "세션 없음" });
    if (!rec.meta.referenceDir) return reply.code(404).send({ error: "참고 폴더가 없는 세션입니다" });
    try {
      return await readEvidence(rec.meta.referenceDir, parseEvidenceQuery(req.query), rec.meta.referencePin);
    } catch (e) {
      if (e instanceof EvidenceError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id/events", async (req, reply) => {
    if (!(await store.get(req.params.id))) return reply.code(404).send({ error: "세션 없음" });
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
    let closed = false;
    const ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
    const end = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      res.end();
    };
    // close는 구독을 기다리기 전에 등록한다: subscribe가 저장 체인을 기다리는 동안 연결이 닫히면 이벤트를 놓친다
    let unsubscribe: (() => void) | null = null;
    res.on("close", () => {
      unsubscribe?.();
      end();
    });
    unsubscribe = await manager.subscribe(
      req.params.id,
      (e) => !closed && res.write(`data: ${JSON.stringify(e)}\n\n`),
      end,
    );
    // 위 확인 뒤 세션이 지워지거나 삭제 중이면 구독이 null이다 → 응답을 열어 둔 채 ping만 보내지 않게 닫는다
    if (!unsubscribe) end();
    // 기다리는 사이 이미 닫혔으면 방금 등록된 구독을 바로 해제한다
    else if (closed) unsubscribe();
  });

  if (deps.webDist) {
    app.register(fastifyStatic, { root: deps.webDist });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith("/api/") ? reply.code(404).send({ error: "없음" }) : reply.sendFile("index.html"),
    );
  }

  return app;
}
