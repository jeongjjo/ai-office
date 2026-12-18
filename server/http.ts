import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { AgentConfig, CreateSessionInput, FollowupInput, Role } from "./types.ts";
import { BusyError, NotFoundError, ShuttingDownError, type SessionManager } from "./sessionManager.ts";
import type { SessionStore } from "./store/sessionStore.ts";
import { MAX_PARTICIPANTS, MIN_PARTICIPANTS } from "./orchestrator/participants.ts";
import { MAX_CONSENSUS_ROUNDS, UNLIMITED_ROUNDS } from "./orchestrator/consensus.ts";

const ROLES: Role[] = ["proposer", "critic", "free"];
const PING_MS = 15_000;

// 주제는 Claude 시스템 프롬프트(--append-system-prompt 인자)에 들어간다 → argv 한도(E2BIG)에 닿지 않게 상한
export const MAX_TOPIC_LENGTH = 4000;
const ROUNDS_ERROR = "라운드는 1~5 사이 정수여야 합니다";
const validRounds = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 5;

/** 무제한·합의 모드면 rounds 대신 상한(50·10)을 쓰고, 아니면 1~5 검증 */
function parseRounds(body: any): { rounds: number; untilConsensus?: true } | string {
  if (body.untilConsensus !== undefined && typeof body.untilConsensus !== "boolean") return "untilConsensus는 true/false여야 합니다";
  if (body.unlimited !== undefined && typeof body.unlimited !== "boolean") return "unlimited는 true/false여야 합니다";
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

function validate(body: any, cfgs: AgentConfig[], availability: Record<string, boolean>): CreateSessionInput | string {
  if (!body || typeof body !== "object") return "요청 본문이 없습니다";
  const topic = typeof body.topic === "string" ? body.topic.trim() : "";
  if (!topic) return "주제를 입력하세요";
  if (topic.length > MAX_TOPIC_LENGTH) return `주제는 ${MAX_TOPIC_LENGTH}자 이내로 입력하세요 (긴 자료는 참고 폴더로)`;
  const rounds = parseRounds(body);
  if (typeof rounds === "string") return rounds;
  const ps = body.participants;
  if (!Array.isArray(ps) || ps.length < MIN_PARTICIPANTS || ps.length > MAX_PARTICIPANTS) {
    return `참가자는 ${MIN_PARTICIPANTS}~${MAX_PARTICIPANTS}명이어야 합니다`;
  }
  const known = new Set(cfgs.map((c) => c.id));
  for (const p of ps) {
    if (!known.has(p?.agentId)) return `등록되지 않은 에이전트: ${p?.agentId}`;
    if (!availability[p.agentId]) return `사용할 수 없는 에이전트(CLI 미설치/미로그인): ${p.agentId}`;
    if (!ROLES.includes(p.role)) return `잘못된 역할: ${p.role}`;
  }
  let referenceDir: string | undefined;
  if (body.referenceDir !== undefined && body.referenceDir !== "") {
    if (typeof body.referenceDir !== "string" || !isAbsolute(body.referenceDir.trim())) return "참고 폴더는 절대경로여야 합니다";
    referenceDir = resolve(body.referenceDir.trim());
    try {
      if (!statSync(referenceDir).isDirectory()) return "참고 폴더가 디렉터리가 아닙니다";
    } catch {
      return "참고 폴더가 존재하지 않습니다";
    }
  }
  return {
    topic, ...rounds, participants: ps.map((p: any) => ({ agentId: p.agentId, role: p.role })),
    ...(referenceDir ? { referenceDir } : {}),
  };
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
  agentConfigs: AgentConfig[];
  availability: Record<string, boolean>;
  webDist?: string;
}): FastifyInstance {
  const app = Fastify({ logger: false });
  const { manager, store, agentConfigs, availability } = deps;

  // DNS 리바인딩 방지: 127.0.0.1 바인딩만으로는 외부 사이트가 자기 도메인을 127.0.0.1로 돌려 동일 출처 요청을
  // 보낼 수 있다 → Host·Origin이 로컬일 때만 받는다. Vite 프록시는 Host(localhost:5173)를 그대로 넘긴다.
  app.addHook("onRequest", async (req, reply) => {
    if (!isLocalHost(req.headers.host) || (req.headers.origin !== undefined && !isLocalOrigin(req.headers.origin))) {
      return reply.code(403).send({ error: "로컬 접속만 허용됩니다" });
    }
  });

  app.get("/api/agents", async () => agentConfigs.map((c) => ({ ...c, available: !!availability[c.id] })));

  app.post("/api/sessions", async (req, reply) => {
    const input = validate(req.body, agentConfigs, availability);
    if (typeof input === "string") return reply.code(400).send({ error: input });
    try {
      return await manager.start(input);
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof BusyError) return reply.code(409).send({ error: e.message });
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/followups", async (req, reply) => {
    const input = validateFollowup(req.body);
    if (typeof input === "string") return reply.code(400).send({ error: input });
    const rec = await store.get(req.params.id);
    if (!rec) return reply.code(404).send({ error: "세션 없음" });
    const unavailable = rec.meta.participants.find((p) => !availability[p.agentId]);
    if (unavailable) return reply.code(400).send({ error: `사용할 수 없는 에이전트(CLI 미설치/미로그인): ${unavailable.agentId}` });
    try {
      return await manager.continue(req.params.id, input);
    } catch (e) {
      if (e instanceof ShuttingDownError) return reply.code(503).send({ error: e.message });
      if (e instanceof BusyError) return reply.code(409).send({ error: e.message });
      if (e instanceof NotFoundError) return reply.code(404).send({ error: e.message });
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/sessions", async () => store.list());

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const rec = await store.get(req.params.id);
    return rec ?? reply.code(404).send({ error: "세션 없음" });
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/stop", async (req, reply) => {
    return manager.stop(req.params.id) ? { ok: true } : reply.code(404).send({ error: "실행 중인 세션이 아닙니다" });
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/conclude", async (req, reply) => {
    return manager.conclude(req.params.id) ? { ok: true } : reply.code(409).send({ error: "결론을 낼 수 있는 진행 중 세션이 아닙니다" });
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
    // 기다리는 사이 이미 닫혔으면 방금 등록된 구독을 바로 해제한다
    if (closed) unsubscribe?.();
  });

  if (deps.webDist) {
    app.register(fastifyStatic, { root: deps.webDist });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith("/api/") ? reply.code(404).send({ error: "없음" }) : reply.sendFile("index.html"),
    );
  }

  return app;
}
