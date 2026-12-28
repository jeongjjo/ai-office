import { homedir, tmpdir } from "node:os";
import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionMeta } from "../../server/types.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/http.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import { GateAgent, input, makeManager, makeRegistry, waitFor } from "./helpers.ts";
import type { FastifyInstance } from "fastify";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";

const quick = (id: string) => new FakeAgent(id, () => [{ type: "text_delta", text: id }, { type: "final", text: id }]);
let app: FastifyInstance;
afterEach(async () => app?.close());

const AUTH = { state: "auth", hint: "터미널에서 codex login" } as const;

/** unavailable에 든 에이전트는 로그인 필요 상태로 만든다 */
async function make(adapters = { claude: quick("claude"), codex: quick("codex") } as any, unavailable: string[] = []) {
  for (const id of unavailable) adapters[id].status = AUTH;
  const registry = await makeRegistry(adapters);
  await registry.refresh();
  const m = makeManager(registry);
  app = buildApp({ manager: m.manager, store: m.store, agents: registry });
  return { ...m, registry, adapters };
}

describe("HTTP API", () => {
  it("GET /api/agents: 설정 + available", async () => {
    await make(undefined, ["codex"]);
    const res = await app.inject("/api/agents");
    expect(res.json()).toEqual([
      expect.objectContaining({ id: "claude", available: true }),
      expect.objectContaining({ id: "codex", available: false }),
    ]);
  });

  it.each([
    ["빈 주제", { ...input(), topic: "  " }],
    ["주제 4001자 (시스템 프롬프트 인자 길이 제한)", { ...input(), topic: "가".repeat(4001) }],
    ["rounds 0", { ...input(), rounds: 0 }],
    ["rounds 6", { ...input(), rounds: 6 }],
    ["rounds 소수", { ...input(), rounds: 1.5 }],
    ["참가자 1명", { ...input(), participants: [{ agentId: "claude", role: "proposer" }] }],
    ["미등록 에이전트", { ...input(), participants: [{ agentId: "claude", role: "proposer" }, { agentId: "gemini", role: "critic" }] }],
    ["잘못된 역할", { ...input(), participants: [{ agentId: "claude", role: "boss" }, { agentId: "codex", role: "critic" }] }],
  ])("POST /api/sessions 400: %s", async (_n, body) => {
    await make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: body });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBeTruthy();
  });

  it("사용 불가 에이전트로 시작하면 400", async () => {
    await make(undefined, ["codex"]);
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: input() });
    expect(res.statusCode).toBe(400);
  });

  it("실행 중 두 번째 POST는 409, stop 후 목록에 stopped", async () => {
    const gate = new GateAgent("claude");
    const { manager } = await make({ claude: gate, codex: quick("codex") });
    const first = await app.inject({ method: "POST", url: "/api/sessions", payload: input() });
    expect(first.statusCode).toBe(200);
    const { id } = first.json();
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/stop` })).statusCode).toBe(200);
    await waitFor(() => manager.runningId() === null);
    const list = (await app.inject("/api/sessions")).json();
    expect(list[0]).toMatchObject({ id, status: "stopped" });
  });

  it("서버 종료 중이면 새 세션·후속 질문은 503", async () => {
    const m = await make();
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    await m.manager.shutdown();
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", rounds: 1 } })).statusCode).toBe(503);
  });

  it("DNS 리바인딩 방지: 로컬이 아닌 Host·Origin은 403", async () => {
    await make();
    expect((await app.inject({ url: "/api/agents", headers: { host: "evil.example:4317" } })).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/agents", headers: { host: "127.0.0.1:4317", origin: "http://evil.example" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/sessions", headers: { host: "localhost:4317", origin: "null" }, payload: input() })).statusCode).toBe(403);
  });
  it.each([
    [{ host: "127.0.0.1:4317" }],
    [{ host: "localhost:5173", origin: "http://localhost:5173" }],
    [{ host: "[::1]:4317", origin: "http://[::1]:4317" }],
  ])("로컬 Host·Origin은 허용 %o", async (headers) => {
    await make();
    expect((await app.inject({ url: "/api/agents", headers })).statusCode).toBe(200);
  });

  it("GET /api/sessions/:id 404 / 200", async () => {
    const { manager } = await make();
    expect((await app.inject("/api/sessions/nope")).statusCode).toBe(404);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.meta.status).toBe("done");
  });

  it("끝난 세션 SSE: data 줄로 리플레이 후 응답 종료", async () => {
    const { manager } = await make();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => manager.runningId() === null);
    const res = await app.inject(`/api/sessions/${id}/events`);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const events = res.body.split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)));
    expect(events[0].type).toBe("session_start");
    expect(events.at(-1).type).toBe("session_end");
  });

  it("없는 세션 SSE는 404", async () => {
    await make();
    expect((await app.inject("/api/sessions/nope/events")).statusCode).toBe(404);
  });

describe("HTTP API 참고 폴더", () => {
  it.each([
    ["상대경로", "relative/dir"],
    ["없는 경로", "/no/such/dir/xyz"],
    ["파일", "/etc/hosts"],
    ["문자열 아님", 123],
  ])("referenceDir 400: %s", async (_n, referenceDir) => {
    await make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), referenceDir } });
    expect(res.statusCode).toBe(400);
  });

  it("유효한 폴더면 세션 메타에 저장된다", async () => {
    const { manager } = await make();
    const dir = process.cwd();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), referenceDir: dir } })).json();
    await waitFor(() => manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.meta.referenceDir).toBe(dir);
    // 근거 링크 경계 고정: 시작 때 실경로·식별자를 서버가 직접 구해 저장 (요청 본문 값은 무시)
    const st = statSync(dir);
    expect(rec.meta.referencePin).toEqual({ realPath: realpathSync(dir), dev: st.dev, ino: st.ino });
  });

  it("요청 본문의 referencePin은 무시한다", async () => {
    const { manager } = await make();
    const dir = process.cwd();
    const fake = { realPath: "/", dev: 1, ino: 2 };
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), referenceDir: dir, referencePin: fake } })).json();
    await waitFor(() => manager.runningId() === null);
    expect((await app.inject(`/api/sessions/${id}`)).json().meta.referencePin.realPath).toBe(realpathSync(dir));
  });
});
});

describe("POST /api/sessions/:id/followups", () => {
  async function done(adapters?: any) {
    const m = await make(adapters);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => m.manager.runningId() === null);
    return { ...m, id };
  }
  const post = (id: string, payload: unknown) => app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: payload as any });

  it.each([
    ["빈 질문", { question: "   ", rounds: 1 }, "질문을 입력하세요"],
    ["rounds 0", { question: "q", rounds: 0 }, "라운드는 1~5 사이 정수여야 합니다"],
    ["rounds 6", { question: "q", rounds: 6 }, "라운드는 1~5 사이 정수여야 합니다"],
    ["rounds 소수", { question: "q", rounds: 1.5 }, "라운드는 1~5 사이 정수여야 합니다"],
  ])("400: %s", async (_n, body, msg) => {
    const { id } = await done();
    const res = await post(id, body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(msg);
  });

  it("없는 id면 404", async () => {
    await done();
    expect((await post("nope", { question: "q", rounds: 1 })).statusCode).toBe(404);
  });

  it("실행 중이면 409", async () => {
    const gate = new GateAgent("claude");
    const m = await make({ claude: gate, codex: quick("codex") });
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    expect((await post(id, { question: "q", rounds: 1 })).statusCode).toBe(409);
    m.manager.stop(id);
    await waitFor(() => m.manager.runningId() === null);
  });

  it("참가자 에이전트가 사용 불가면 400", async () => {
    const { id, adapters } = await done();
    adapters.codex.status = AUTH; // 세션 시작 뒤 로그아웃 → 후속 질문 직전 재확인에서 걸린다
    expect((await post(id, { question: "q", rounds: 1 })).statusCode).toBe(400);
  });

  it("정상: 200 {id}, 질문은 trim되어 기록", async () => {
    const { id, manager, store } = await done();
    const res = await post(id, { question: "  더 파봐  ", rounds: 2 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id });
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.events.find((e) => e.type === "followup_start")).toMatchObject({ question: "더 파봐", rounds: 2 });
  });
});

it("주제 4000자는 허용", async () => {
  const m = await make();
  const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), topic: "가".repeat(4000) } });
  expect(res.statusCode).toBe(200);
  await waitFor(() => m.manager.runningId() === null);
});

describe("SSE 연결 종료", () => {
  it("구독이 끝나기 전에 연결이 닫혀도 구독을 해제한다 (리스너·ping 누수 방지)", async () => {
    const m = await make();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => m.manager.runningId() === null);
    let resolveSub!: (u: () => void) => void;
    let unsubscribed = false;
    m.manager.subscribe = () => new Promise((r) => (resolveSub = r)) as any;
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as any).port;
    const req = request({ host: "127.0.0.1", port, path: `/api/sessions/${id}/events` });
    req.on("error", () => {});
    req.end();
    await waitFor(() => resolveSub !== undefined);
    req.destroy();
    await new Promise((r) => setTimeout(r, 50));
    resolveSub(() => (unsubscribed = true));
    await waitFor(() => unsubscribed);
  });
});

describe("합의 모드·결론 요청 API", () => {
  const consensusInput = () => { const { rounds: _r, ...rest } = input(); return { ...rest, untilConsensus: true }; };

  it("untilConsensus만 주면 rounds 없이 생성, meta rounds 10", async () => {
    const m = await make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: consensusInput() });
    expect(res.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${res.json().id}`)).json();
    expect(rec.meta).toMatchObject({ rounds: 10, untilConsensus: true });
  });

  it("unlimited: true면 합의 모드 + meta rounds 50, boolean이 아니면 400", async () => {
    const m = await make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...consensusInput(), unlimited: true } });
    expect(res.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    expect((await app.inject(`/api/sessions/${res.json().id}`)).json().meta).toMatchObject({ rounds: 50, untilConsensus: true });
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), unlimited: "yes" } })).statusCode).toBe(400);
  });

  it("confirmEachRound: 새 세션·후속 질문 rounds 50으로 받고, 합의·무제한과 같이 오거나 boolean이 아니면 400", async () => {
    const m = await make();
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/sessions", payload });
    for (const bad of [{ confirmEachRound: "yes" }, { confirmEachRound: true, untilConsensus: true }, { confirmEachRound: true, unlimited: true }]) {
      expect((await post({ ...input(), ...bad })).statusCode).toBe(400);
    }
    const res = await post({ ...input(), confirmEachRound: true });
    expect(res.statusCode).toBe(200);
    const { id } = res.json();
    m.manager.stop(id);
    await waitFor(() => m.manager.runningId() === null);
    expect((await app.inject(`/api/sessions/${id}`)).json().meta).toMatchObject({ rounds: 50, confirmEachRound: true });
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", confirmEachRound: true, untilConsensus: true } })).statusCode).toBe(400);
    const ok = await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", confirmEachRound: true } });
    expect(ok.statusCode).toBe(200);
    m.manager.stop(id);
    await waitFor(() => m.manager.runningId() === null);
  });

  it("independentFirst: true면 메타에 저장, boolean이 아니면 400", async () => {
    const m = await make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), independentFirst: true } });
    expect(res.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    expect((await app.inject(`/api/sessions/${res.json().id}`)).json().meta).toMatchObject({ independentFirst: true });
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), independentFirst: "yes" } })).statusCode).toBe(400);
  });

  it("untilConsensus가 boolean이 아니면 400", async () => {
    await make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), untilConsensus: "yes" } });
    expect(res.statusCode).toBe(400);
  });

  it("후속 질문도 untilConsensus 허용, 잘못된 값 400", async () => {
    const m = await make();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => m.manager.runningId() === null);
    const bad = await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", untilConsensus: 1 } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", untilConsensus: true } });
    expect(ok.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.events.find((e: any) => e.type === "followup_start")).toMatchObject({ rounds: 10, untilConsensus: true });
  });

  it("conclude: 진행 중 200, 없거나 끝난 세션 409", async () => {
    const gate = new GateAgent("claude");
    const m = await make({ claude: gate, codex: quick("codex") });
    expect((await app.inject({ method: "POST", url: "/api/sessions/nope/conclude" })).statusCode).toBe(409);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input(3) })).json();
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/conclude` })).statusCode).toBe(200);
    await waitFor(() => { gate.release(); return m.manager.runningId() === null; });
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/conclude` })).statusCode).toBe(409);
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.meta.status).toBe("done");
    expect(rec.events.filter((e: any) => e.type === "turn_start")).toHaveLength(1);
    expect(rec.events.find((e: any) => e.type === "rounds_end")).toMatchObject({ reason: "user", round: 1 });
  });
});

describe("에이전트 API", () => {
  const llama = (baseUrl = "http://127.0.0.1:9/v1") => ({ displayName: "Llama", avatar: "🦙", color: "#123456", adapter: "openai-compat", baseUrl, model: "llama3" });

  it("GET /api/agents: status·capabilities·available", async () => {
    await make(undefined, ["codex"]);
    const list = (await app.inject("/api/agents")).json();
    expect(list[0]).toMatchObject({ id: "claude", builtin: true, available: true, status: { state: "ok" }, capabilities: { readFiles: true } });
    expect(list[1]).toMatchObject({ id: "codex", available: false, status: AUTH });
  });

  it("POST /api/agents: 등록 후 목록에 포함 / 잘못된 입력은 400", async () => {
    await make();
    const res = await app.inject({ method: "POST", url: "/api/agents", payload: llama() });
    expect(res.statusCode).toBe(200);
    const id = res.json().id;
    expect((await app.inject("/api/agents")).json().map((a: any) => a.id)).toContain(id);
    const bad = await app.inject({ method: "POST", url: "/api/agents", payload: { ...llama(), color: "red" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("색은 #rrggbb 형식이어야 합니다");
  });

  it("PATCH: 기본 에이전트 400, 사용자 에이전트 숨김 200", async () => {
    await make();
    expect((await app.inject({ method: "PATCH", url: "/api/agents/claude", payload: { hidden: true } })).statusCode).toBe(400);
    const { id } = (await app.inject({ method: "POST", url: "/api/agents", payload: llama() })).json();
    const res = await app.inject({ method: "PATCH", url: `/api/agents/${id}`, payload: { hidden: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, hidden: true });
  });

  it("POST /api/agents/refresh: 다시 확인한 목록", async () => {
    const { adapters } = await make();
    adapters.codex.status = AUTH;
    const list = (await app.inject({ method: "POST", url: "/api/agents/refresh" })).json();
    expect(list.find((a: any) => a.id === "codex")).toMatchObject({ available: false, status: AUTH });
  });

  it("POST /api/agents/test: 로컬 LLM 연결 테스트 + 모델 목록", async () => {
    await make();
    const srv = createServer((_q, r) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "llama3" }] })));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
      const res = await app.inject({ method: "POST", url: "/api/agents/test", payload: llama(url) });
      expect(res.json()).toEqual({ status: { state: "ok" }, models: ["llama3"] });
    } finally {
      srv.close();
    }
  });

  it("세션 시작 직전 재확인: 그새 로그아웃했으면 400 + 이름과 안내", async () => {
    const { adapters } = await make();
    adapters.codex.status = AUTH; // 마지막 확인은 ok였음
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: input() });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("Codex: 터미널에서 codex login");
  });

  it("숨긴 에이전트로 새 세션은 400, 기존 세션 후속 질문은 허용", async () => {
    const m = await make();
    const { id: agentId } = (await app.inject({ method: "POST", url: "/api/agents", payload: { displayName: "Haiku", avatar: "🐇", color: "#abcdef", adapter: "claude-cli" } })).json();
    const body = { ...input(), participants: [{ agentId: "claude", role: "proposer" }, { agentId, role: "critic" }] };
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: body })).json();
    await waitFor(() => m.manager.runningId() === null);
    await app.inject({ method: "PATCH", url: `/api/agents/${agentId}`, payload: { hidden: true } });
    const again = await app.inject({ method: "POST", url: "/api/sessions", payload: body });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toContain("숨긴 에이전트");
    const fu = await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", rounds: 1 } });
    expect(fu.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
  });

  it("Codex + 참고 폴더가 홈 폴더면 400 (읽기 제한 불가)", async () => {
    await make();
    const res = await app.inject({
      method: "POST", url: "/api/sessions",
      payload: { ...input(), referenceDir: homedir(), participants: [{ agentId: "claude", role: "proposer" }, { agentId: "codex", role: "critic" }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("홈 폴더");
  });

  it("로컬 LLM + 참고 폴더는 400", async () => {
    const { registry } = await make();
    const cfg = await registry.add(llama());
    (registry.adapters()[cfg.id] as any).status = { state: "ok" };
    const res = await app.inject({
      method: "POST", url: "/api/sessions",
      payload: { ...input(), referenceDir: process.cwd(), participants: [{ agentId: "claude", role: "proposer" }, { agentId: cfg.id, role: "critic" }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("로컬 LLM은 참고 폴더를 읽을 수 없습니다: Llama");
  });

  it("외부 Origin의 에이전트 등록은 403", async () => {
    await make();
    const res = await app.inject({ method: "POST", url: "/api/agents", headers: { origin: "http://evil.example" }, payload: llama() });
    expect(res.statusCode).toBe(403);
  });
});

describe("POST /api/sessions/:id/retry", () => {
  const retry = (id: string, payload: unknown) => app.inject({ method: "POST", url: `/api/sessions/${id}/retry`, payload: payload as any });
  async function failed() {
    let down = true;
    const codex = new FakeAgent("codex", () => (down ? [{ type: "error", message: "끊김" }] : [{ type: "final", text: "x" }]));
    const m = await make({ claude: quick("claude"), codex });
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => m.manager.runningId() === null);
    down = false;
    return { ...m, id };
  }

  it("mode 누락·잘못된 값 400", async () => {
    const { id } = await failed();
    expect((await retry(id, {})).statusCode).toBe(400);
    expect((await retry(id, { mode: "again" })).statusCode).toBe(400);
  });

  it("없는 세션 404", async () => {
    await make();
    expect((await retry("nope", { mode: "resume" })).statusCode).toBe(404);
  });

  it("완료 세션 400 + 안내", async () => {
    const m = await make();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => m.manager.runningId() === null);
    const res = await retry(id, { mode: "resume" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("실패하거나 중단된 세션만 재시도할 수 있습니다");
  });

  it("실패 세션 재시도 200 → done", async () => {
    const { id, manager, store } = await failed();
    const res = await retry(id, { mode: "resume" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id });
    await waitFor(() => manager.runningId() === null);
    expect((await store.get(id))!.meta.status).toBe("done");
  });

  it("참가 에이전트가 아직 끊겨 있으면 400 + 안내", async () => {
    const { id, adapters } = await failed();
    adapters.codex.status = AUTH;
    const res = await retry(id, { mode: "resume" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("Codex: 터미널에서 codex login");
  });
});

describe("GET /api/sessions/:id/file (근거 링크)", () => {
  const meta = (id: string, referenceDir?: string): SessionMeta => ({
    id, topic: "t", participants: [], rounds: 1, status: "done", createdAt: new Date().toISOString(), ...(referenceDir ? { referenceDir } : {}),
  });
  async function setup() {
    const m = await make();
    const dir = mkdtempSync(join(tmpdir(), "evref-"));
    writeFileSync(join(dir, "a.ts"), "one\ntwo\nthree\n");
    const st = statSync(realpathSync(dir));
    await m.store.create({ ...meta("withRef", dir), referencePin: { realPath: realpathSync(dir), dev: st.dev, ino: st.ino } });
    await m.store.create(meta("oldRef", dir)); // 고정값 없는 옛 세션
    await m.store.create(meta("noRef"));
    return m;
  }

  it("없는 세션 404, 참고 폴더 없는 세션 404", async () => {
    await setup();
    const a = await app.inject("/api/sessions/nope/file?path=a.ts");
    expect(a.statusCode).toBe(404);
    expect(a.json().error).toBe("세션 없음");
    const b = await app.inject("/api/sessions/noRef/file?path=a.ts");
    expect(b.statusCode).toBe(404);
    expect(b.json().error).toBe("참고 폴더가 없는 세션입니다");
  });

  const onMac = process.platform === "darwin";

  it.skipIf(onMac)("macOS 외 OS는 501 (경로 전체 링크 금지를 보장할 수 없어 기능을 끔)", async () => {
    await setup();
    const res = await app.inject("/api/sessions/withRef/file?path=a.ts");
    expect(res.statusCode).toBe(501);
  });

  it.runIf(onMac)("고정값 없는 옛 세션은 409", async () => {
    await setup();
    const res = await app.inject("/api/sessions/oldRef/file?path=a.ts");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("근거 링크 이전에 만든 세션이라 참고 폴더를 확인할 수 없습니다");
  });

  it.runIf(onMac)("세션 시작 때와 다른 폴더면 409", async () => {
    const m = await setup();
    const dir = mkdtempSync(join(tmpdir(), "evref-"));
    writeFileSync(join(dir, "a.ts"), "x\n");
    await m.store.create({ ...meta("pinned", dir), referencePin: { realPath: realpathSync(dir), dev: 0, ino: 0 } });
    const res = await app.inject("/api/sessions/pinned/file?path=a.ts");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("참고 폴더가 세션 시작 때와 다릅니다 (옮겨졌거나 바뀜)");
  });

  it.runIf(onMac)("참고 폴더 안 파일은 200 + 조각", async () => {
    await setup();
    const res = await app.inject("/api/sessions/withRef/file?path=a.ts&start=2");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ start: 2, end: 2, lines: ["one", "two", "three"] });
  });

  it.runIf(onMac).each([
    ["../x", "path=..%2Fx", 403],
    ["start 0", "path=a.ts&start=0", 400],
  ])("거부: %s", async (_n, qs, code) => {
    await setup();
    const res = await app.inject(`/api/sessions/withRef/file?${qs}`);
    expect(res.statusCode).toBe(code);
    expect(res.json().error).toBeTruthy();
  });
});

describe("세션 보관·삭제 API", () => {
  async function finished() {
    const m = await make();
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    return { ...m, id };
  }

  it("PATCH archived true → 목록에 archived, false → 키 없음", async () => {
    const { id } = await finished();
    const res = await app.inject({ method: "PATCH", url: `/api/sessions/${id}`, payload: { archived: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, archived: true });
    expect((await app.inject("/api/sessions")).json()[0].archived).toBe(true);
    await app.inject({ method: "PATCH", url: `/api/sessions/${id}`, payload: { archived: false } });
    expect("archived" in (await app.inject("/api/sessions")).json()[0]).toBe(false);
  });

  it.each([[{ archived: "y" }], [{}], [{ archived: true, topic: "x" }]])("PATCH 본문 오류 → 400: %j", async (payload) => {
    const { id } = await finished();
    expect((await app.inject({ method: "PATCH", url: `/api/sessions/${id}`, payload })).statusCode).toBe(400);
  });

  it("DELETE → 200, 이후 상세·이벤트 404", async () => {
    const { id } = await finished();
    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect((await app.inject(`/api/sessions/${id}`)).statusCode).toBe(404);
    expect((await app.inject(`/api/sessions/${id}/events`)).statusCode).toBe(404);
    expect((await app.inject("/api/sessions")).json()).toEqual([]);
  });

  it("진행 중 세션 PATCH·DELETE → 409", async () => {
    const gate = new GateAgent("claude");
    const { manager } = await make({ claude: gate, codex: quick("codex") });
    const { id } = await manager.start(input());
    expect((await app.inject({ method: "DELETE", url: `/api/sessions/${id}` })).statusCode).toBe(409);
    expect((await app.inject({ method: "PATCH", url: `/api/sessions/${id}`, payload: { archived: true } })).statusCode).toBe(409);
    manager.stop(id);
    await waitFor(() => manager.runningId() === null);
  });

  it("없는 id·대소문자 다른 id·경로 탈출 → 404, 원래 세션 그대로", async () => {
    const { id } = await finished();
    for (const bad of ["nope", id.toUpperCase() === id ? id.toLowerCase() : id.toUpperCase(), "%2E%2E%2Fx", "a.b"]) {
      expect((await app.inject({ method: "DELETE", url: `/api/sessions/${bad}` })).statusCode).toBe(404);
      expect((await app.inject({ method: "PATCH", url: `/api/sessions/${bad}`, payload: { archived: true } })).statusCode).toBe(404);
    }
    expect((await app.inject(`/api/sessions/${id}`)).statusCode).toBe(200);
  });

  it("DELETE도 로컬이 아닌 Origin이면 403", async () => {
    const { id } = await finished();
    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${id}`, headers: { host: "127.0.0.1:4317", origin: "http://evil.example" } });
    expect(res.statusCode).toBe(403);
    expect((await app.inject(`/api/sessions/${id}`)).statusCode).toBe(200);
  });
});

describe("삭제 중 SSE", () => {
  it("삭제 진행 중 들어온 /events는 열린 채 남지 않고 바로 끝난다", async () => {
    const m = await make();
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = m.store.remove.bind(m.store);
    vi.spyOn(m.store, "remove").mockImplementation(async (rid) => {
      await gate;
      return orig(rid);
    });
    const deleting = m.manager.delete(id);
    const res = await Promise.race([
      app.inject(`/api/sessions/${id}/events`),
      new Promise<"hang">((r) => setTimeout(() => r("hang"), 1000)),
    ]);
    release();
    await deleting;
    expect(res).not.toBe("hang");
  });
});

describe("삭제 실패 응답", () => {
  it("중간에 실패하면 500 + 다시 삭제하라는 안내와 원인", async () => {
    const m = await make();
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    vi.spyOn(m.store, "remove").mockRejectedValueOnce(new Error("EACCES: permission denied"));
    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${id}` });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toContain("다시 삭제");
    expect(res.json().error).toContain("EACCES");
  });
});

describe("POST /api/sessions/:id/directive", () => {
  it("빈 문자열·공백만·2001자 400, 없는 세션 409, 진행 중 200 {pending}", async () => {
    const gate = new GateAgent("claude");
    const m = await make({ claude: gate, codex: quick("codex") });
    const post = (id: string, payload: unknown) => app.inject({ method: "POST", url: `/api/sessions/${id}/directive`, payload: payload as object });
    expect((await post("nope", { text: "X" })).statusCode).toBe(409);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input(1) })).json();
    for (const bad of [{}, { text: 1 }, { text: "" }, { text: "   " }, { text: "가".repeat(2001) }]) expect((await post(id, bad)).statusCode).toBe(400);
    const ok = await post(id, { text: "  비용은 빼  " });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ pending: 1 });
    expect((await post(id, { text: "가".repeat(2000) })).json()).toEqual({ pending: 2 });
    await waitFor(() => { gate.release(); return m.manager.runningId() === null; });
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.events.find((e: any) => e.type === "directive")).toMatchObject({ text: "비용은 빼" });
    expect((await post(id, { text: "X" })).statusCode).toBe(409);
  });
});

describe("POST /api/sessions/:id/next-round", () => {
  it("없는 세션 409, 멈춤 중 200 → 다음 라운드, 끝난 세션 409", async () => {
    const m = await make();
    const next = (id: string, round: unknown = 1) => app.inject({ method: "POST", url: `/api/sessions/${id}/next-round`, payload: { round } });
    expect((await next("nope")).statusCode).toBe(409);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), confirmEachRound: true } })).json();
    const pauses = async () => (await m.store.get(id))!.events.filter((e) => e.type === "round_pause").length;
    await waitFor(async () => (await pauses()) === 1);
    const noRound = await app.inject({ method: "POST", url: `/api/sessions/${id}/next-round`, payload: {} });
    expect(noRound.statusCode).toBe(400);
    for (const bad of [null, "1", 0, 1.5]) expect((await next(id, bad)).statusCode).toBe(400);
    expect((await next(id, 2)).statusCode).toBe(409); // 화면이 본 라운드와 멈춘 라운드가 다르다
    const ok = await next(id, 1);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    await waitFor(async () => (await pauses()) === 2);
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/conclude` })).statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    expect((await next(id, 2)).statusCode).toBe(409);
  });
});


describe("실행 모드 HTTP", () => {
  const PLAN = "## 목표\nx\n\n## 변경할 파일\n- `a.ts`\n";
  async function makeExec() {
    const { makeEnv } = await import("../execution/helpers.ts");
    const { PLAN_PROMPT_PREFIX } = await import("../../server/execution/prompts.ts");
    const env = makeEnv();
    const claude = new FakeAgent("claude", (i) => {
      if (i.prompt.startsWith(PLAN_PROMPT_PREFIX)) return [{ type: "final", text: PLAN }];
      if (i.execution?.role === "implementer") writeFileSync(join(i.cwd, "a.ts"), "export const a = 9;\n");
      return [{ type: "final", text: "- 없음" }];
    });
    const registry = await makeRegistry({ claude, codex: new FakeAgent("codex", () => [{ type: "final", text: "- 없음" }]) });
    await registry.refresh();
    const m = makeManager(registry, mkdtempSync(join(tmpdir(), "http-exec-")), { execRoot: env.root });
    app = buildApp({ manager: m.manager, store: m.store, agents: registry });
    const body = (over: Record<string, unknown> = {}) => ({ mode: "execute", requirement: "a를 9로", projectDir: env.src, implementer: "claude", reviewer: "codex", ...over });
    return { ...m, env, claude, body };
  }
  const post = (url: string, payload?: unknown) => app.inject({ method: "POST", url, payload: payload as any });

  it("시작 → 승인 → diff 조회 → 폐기, writable은 무시", async () => {
    const x = await makeExec();
    const res = await post("/api/sessions", x.body({ writable: true }));
    expect(res.statusCode).toBe(200);
    const { id } = res.json();
    await waitFor(() => x.manager.runningId() === null);
    expect(x.claude.calls[0]!.writable).toBeUndefined();
    const rec = (await x.store.get(id))!;
    const ready = rec.events.find((e) => e.type === "plan_ready") as any;
    expect((await post(`/api/sessions/${id}/plan/approve`, {})).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/plan/approve`, { planHash: "x", baselineHash: ready.baselineHash })).statusCode).toBe(409);
    expect((await app.inject(`/api/sessions/${id}/changes`)).statusCode).toBe(404);
    expect((await post(`/api/sessions/${id}/plan/approve`, { planHash: ready.planHash, baselineHash: ready.baselineHash })).statusCode).toBe(200);
    await waitFor(() => x.manager.runningId() === null);
    expect((await post(`/api/sessions/${id}/plan/approve`, { planHash: ready.planHash, baselineHash: ready.baselineHash })).statusCode).toBe(409);
    expect((await post(`/api/sessions/${id}/plan/reject`)).statusCode).toBe(409);
    const changes = (await app.inject(`/api/sessions/${id}/changes`)).json();
    expect(changes).toMatchObject({ tampered: false, discarded: false, review: { status: "ok" }, files: [{ path: "a.ts", type: "modified", outOfPlan: false }] });
    expect((await post(`/api/sessions/${id}/retry`, { mode: "resume" })).statusCode).toBe(409);
    expect((await post(`/api/sessions/${id}/followups`, { question: "q", rounds: 1 })).statusCode).toBe(409);
    expect((await post(`/api/sessions/${id}/discard`)).statusCode).toBe(200);
    expect((await post(`/api/sessions/${id}/discard`)).statusCode).toBe(409);
    expect((await app.inject(`/api/sessions/${id}/changes`)).json().discarded).toBe(true);
    x.env.cleanup();
  });

  it("적용 미리보기 → 적용 → 되돌리기: 오류 코드 400·409·404, 이벤트와 원본", async () => {
    const x = await makeExec();
    const { id } = (await post("/api/sessions", x.body())).json();
    await waitFor(() => x.manager.runningId() === null);
    const ready = (await x.store.get(id))!.events.find((e) => e.type === "plan_ready") as any;
    expect((await app.inject(`/api/sessions/${id}/apply/preview`)).statusCode).toBe(409); // 승인 대기
    await post(`/api/sessions/${id}/plan/approve`, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    await waitFor(() => x.manager.runningId() === null);
    const preview = (await app.inject(`/api/sessions/${id}/apply/preview`)).json();
    expect(preview).toMatchObject({ conflicts: [], files: [{ path: "a.ts", action: "write", outOfPlan: false }], untested: true });
    expect((await post(`/api/sessions/${id}/apply`, {})).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/apply`, { changesHash: preview.changesHash })).statusCode).toBe(400); // 미테스트 확인 없음
    expect((await post(`/api/sessions/${id}/apply`, { changesHash: "x", confirmUntested: true })).statusCode).toBe(409);
    expect((await post(`/api/sessions/${id}/revert`, { startedAt: "x" })).statusCode).toBe(409); // 적용 기록 없음
    expect((await post(`/api/sessions/${id}/revert`, {})).statusCode).toBe(400); // 화면이 본 적용 기록 없음
    writeFileSync(join(x.env.src, "a.ts"), "user\n");
    const conflict = await post(`/api/sessions/${id}/apply`, { changesHash: preview.changesHash, confirmUntested: true });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().conflicts).toEqual([{ path: "a.ts", reason: expect.stringContaining("승인 이후 원본이 바뀌었다") }]);
    writeFileSync(join(x.env.src, "a.ts"), "export const a = 1;\n");
    const ok = await post(`/api/sessions/${id}/apply`, { changesHash: preview.changesHash, confirmUntested: true });
    expect(ok.json()).toEqual({ applied: 1, skipped: 0 });
    expect(readFileSync(join(x.env.src, "a.ts"), "utf8")).toBe("export const a = 9;\n");
    expect((await post(`/api/sessions/${id}/apply`, { changesHash: preview.changesHash, confirmUntested: true })).statusCode).toBe(409); // 중복
    const applied = (await app.inject(`/api/sessions/${id}/changes`)).json().apply;
    expect(applied).toEqual({ state: "done", candidate: "a", startedAt: expect.any(String), files: [{ path: "a.ts", now: "applied" }] });
    expect((await post(`/api/sessions/${id}/revert`, { startedAt: "2000-01-01T00:00:00.000Z" })).statusCode).toBe(409); // 다른 적용 기록
    expect(readFileSync(join(x.env.src, "a.ts"), "utf8")).toBe("export const a = 9;\n");
    expect((await post(`/api/sessions/${id}/revert`, { startedAt: applied.startedAt })).json()).toEqual({ restored: 1, kept: [], baselineTampered: [] });
    expect(readFileSync(join(x.env.src, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    const types = (await x.store.get(id))!.events.map((e) => e.type);
    expect(types.slice(-4)).toEqual(["apply_end", "session_end", "revert_end", "session_end"]);
    expect((await app.inject("/api/sessions/nope/apply/preview")).statusCode).toBe(404);
    // 테스트 실행 경로 (P3 PR2b): 입력 검증·의존성 차단 사유·로그 없음
    expect((await post(`/api/sessions/${id}/checks`, { script: "lint", checkHash: "x" })).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/checks`, { script: "test" })).statusCode).toBe(400);
    const cp = await app.inject(`/api/sessions/${id}/checks/preview`);
    expect(cp.statusCode).toBe(200);
    expect(cp.json().deps).toMatchObject({ ok: false });
    if (process.platform === "darwin") {
      const blocked = await post(`/api/sessions/${id}/checks`, { script: "test", checkHash: "x" });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().reasons.length).toBeGreaterThan(0);
    }
    expect((await app.inject(`/api/sessions/${id}/checks/nope/log`)).statusCode).toBe(404);
    expect((await app.inject(`/api/sessions/${id}/checks/..%2Fx/log`)).statusCode).toBe(404);
    x.env.cleanup();
  });

  it("후보 인자 (P3 PR3): 잘못된 이름 400, 기본은 최신 온전한 후보, 로그는 checks_start의 후보, 폐기는 모든 후보", async () => {
    const { executionPaths } = await import("../../server/execution/storage.ts");
    const { rescanChangesHash } = await import("../../server/execution/changes.ts");
    const { WORKSPACE_MARKER } = await import("../../server/execution/manifest.ts");
    const { cpSync, existsSync, mkdirSync } = await import("node:fs");
    const x = await makeExec();
    const { id } = (await post("/api/sessions", x.body())).json();
    await waitFor(() => x.manager.runningId() === null);
    const ready = (await x.store.get(id))!.events.find((e) => e.type === "plan_ready") as any;
    await post(`/api/sessions/${id}/plan/approve`, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    await waitFor(() => x.manager.runningId() === null);
    expect((await app.inject(`/api/sessions/${id}/changes?candidate=c`)).statusCode).toBe(400);
    expect((await app.inject(`/api/sessions/${id}/apply/preview?candidate=c`)).statusCode).toBe(400);
    expect((await app.inject(`/api/sessions/${id}/checks/preview?candidate=c`)).statusCode).toBe(400);
    const hashA = (await app.inject(`/api/sessions/${id}/changes`)).json().changesHash;
    expect((await post(`/api/sessions/${id}/apply`, { changesHash: hashA, confirmUntested: true, candidate: "z" })).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/checks`, { script: "test", checkHash: "x", candidate: "z" })).statusCode).toBe(400);
    // b 고정 기록을 직접 만든다 (수정 흐름은 뒤 작업)
    const paths = executionPaths(x.env.root, id);
    cpSync(paths.workspace("a"), paths.workspace("b"), { recursive: true });
    writeFileSync(join(paths.workspace("b"), WORKSPACE_MARKER), JSON.stringify({ id, candidate: "b", createdAt: new Date().toISOString() }));
    writeFileSync(join(paths.workspace("b"), "a.ts"), "export const a = 10;\n");
    const hashB = rescanChangesHash(paths.baseline, paths.workspace("b"));
    mkdirSync(paths.candidate("b"), { recursive: true });
    writeFileSync(join(paths.candidate("b"), "changes.json"), JSON.stringify({ changesHash: hashB, changes: [], files: [], partial: false }));
    await x.store.append(id, { type: "changes_ready", candidate: "b", changesHash: hashB, added: 0, modified: 1, deleted: 0, outOfPlan: [] });
    expect((await app.inject(`/api/sessions/${id}/changes`)).json().changesHash).toBe(hashB);
    expect((await app.inject(`/api/sessions/${id}/changes?candidate=a`)).json()).toMatchObject({ changesHash: hashA, review: { status: "ok" } });
    expect((await app.inject(`/api/sessions/${id}/changes?candidate=b`)).json().review.status).toBe("none"); // a의 리뷰가 b로 넘어가지 않는다
    expect((await app.inject(`/api/sessions/${id}/apply/preview`)).json().changesHash).toBe(hashB);
    // 옛 화면(candidate 없음)이 a의 해시로 적용 → 기본 후보 b와 불일치 409 (새로고침 안내)
    const stale = await post(`/api/sessions/${id}/apply`, { changesHash: hashA, confirmUntested: true });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatch(/새로고침/);
    // 로그: b의 checks_start runId는 candidates/b/checks/에서
    await x.store.append(id, { type: "checks_start", runId: "rb", candidate: "b", changesHash: hashB, checkHash: "c", script: "test" });
    mkdirSync(join(paths.candidate("b"), "checks"), { recursive: true });
    writeFileSync(join(paths.candidate("b"), "checks", "rb.log"), "b 로그");
    const log = await app.inject(`/api/sessions/${id}/checks/rb/log`);
    expect(log.statusCode).toBe(200);
    expect(log.json().text).toBe("b 로그");
    await x.store.finish(id, "done", undefined, [{ type: "checks_end", runId: "rb", candidate: "b", changesHash: hashB, checkHash: "c", script: "test", outcome: "interrupted", durationMs: 0, outputBytes: 0, truncated: false, baselineChanged: [], cleanupOk: true }]);
    // a는 명시하면 그대로 적용·되돌리기 된다. 되돌리기 기록은 journal의 후보
    const ok = await post(`/api/sessions/${id}/apply`, { changesHash: hashA, confirmUntested: true, candidate: "a" });
    expect(ok.statusCode).toBe(200);
    expect((await x.store.get(id))!.events.findLast((e) => e.type === "apply_end")).toMatchObject({ candidate: "a", ok: true });
    const startedAt = (await app.inject(`/api/sessions/${id}/changes?candidate=a`)).json().apply.startedAt;
    expect((await post(`/api/sessions/${id}/revert`, { startedAt })).statusCode).toBe(200);
    expect((await x.store.get(id))!.events.findLast((e) => e.type === "revert_end")).toMatchObject({ candidate: "a" });
    expect((await post(`/api/sessions/${id}/discard`)).statusCode).toBe(200);
    expect(existsSync(paths.workspace("a")) || existsSync(paths.workspace("b"))).toBe(false);
    x.env.cleanup();
  });

  it("수정 1회 (P3 PR3): changesHash·runIds 없으면 400, 대상 없으면 409, 실패한 a면 202 { id }, 2회째 409", async () => {
    const x = await makeExec();
    const { id } = (await post("/api/sessions", x.body())).json();
    await waitFor(() => x.manager.runningId() === null);
    const ready = (await x.store.get(id))!.events.find((e) => e.type === "plan_ready") as any;
    await post(`/api/sessions/${id}/plan/approve`, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    await waitFor(() => x.manager.runningId() === null);
    const hashA = (await app.inject(`/api/sessions/${id}/changes`)).json().changesHash;
    expect((await post(`/api/sessions/${id}/fix`, {})).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: 1 })).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: hashA })).statusCode).toBe(400); // runIds 없음
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: hashA, runIds: [] })).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: hashA, runIds: [1] })).statusCode).toBe(400);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: hashA, runIds: ["r1"] })).statusCode).toBe(409); // 실패한 테스트 없음
    const base = { runId: "r1", candidate: "a", changesHash: hashA, checkHash: "c", script: "test" as const };
    await x.store.append(id, { type: "checks_start", ...base });
    await x.store.finish(id, "done", undefined, [{ type: "checks_end", ...base, outcome: "failed", exitCode: 1, durationMs: 1, outputBytes: 0, truncated: false, baselineChanged: [], cleanupOk: true }]);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: "x", runIds: ["r1"] })).statusCode).toBe(409);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: hashA, runIds: ["r0"] })).statusCode).toBe(409); // 확인한 실행과 다름
    const res = await post(`/api/sessions/${id}/fix`, { changesHash: hashA, runIds: ["r1"] });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ id });
    await waitFor(() => x.manager.runningId() === null);
    expect((await post(`/api/sessions/${id}/fix`, { changesHash: hashA, runIds: ["r1"] })).statusCode).toBe(409);
    x.env.cleanup();
  });

  it("낡은 승인 409는 바뀐 경로를 준다, 거부는 stopped", async () => {
    const x = await makeExec();
    const { id } = (await post("/api/sessions", x.body())).json();
    await waitFor(() => x.manager.runningId() === null);
    const ready = (await x.store.get(id))!.events.find((e) => e.type === "plan_ready") as any;
    writeFileSync(join(x.env.src, ".git", "index"), "IDX2");
    const res = await post(`/api/sessions/${id}/plan/approve`, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    expect(res.statusCode).toBe(409);
    expect(res.json().paths).toEqual([".git/index"]);
    expect((await post(`/api/sessions/${id}/plan/reject`)).statusCode).toBe(200);
    expect((await x.store.get(id))!.meta.status).toBe("stopped");
    x.env.cleanup();
  });

  it("다시 계획: 새 세션 id를 주고 기존은 stopped, 끝난 세션도 다시 계획, 진행 중 409, 없는 세션 404", async () => {
    const x = await makeExec();
    const { id } = (await post("/api/sessions", x.body())).json();
    await waitFor(() => x.manager.runningId() === null);
    const res = await post(`/api/sessions/${id}/plan/replan`);
    expect(res.statusCode).toBe(200);
    const next = res.json().id;
    await waitFor(() => x.manager.runningId() === null);
    expect((await x.store.get(id))!.meta.status).toBe("stopped");
    expect((await x.store.get(next))!.meta.status).toBe("awaiting_approval");
    // 끝난(거부된) 세션은 기록을 그대로 두고 새 세션만 만든다
    const again = await post(`/api/sessions/${id}/plan/replan`);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).not.toBe(next);
    // 새 계획이 자리를 쥔 동안엔 409
    expect((await post(`/api/sessions/${next}/plan/replan`)).statusCode).toBe(409);
    await waitFor(() => x.manager.runningId() === null);
    expect((await x.store.get(id))!.events.filter((e) => e.type === "phase" && e.phase === "discarded")).toHaveLength(1);
    expect((await post(`/api/sessions/nope/plan/replan`)).statusCode).toBe(404);
    x.env.cleanup();
  });

  it("실행 기록 파일 손상: 승인·diff 조회가 파일 이름을 밝힌 500", async () => {
    const { executionPaths } = await import("../../server/execution/storage.ts");
    const x = await makeExec();
    const { id } = (await post("/api/sessions", x.body())).json();
    await waitFor(() => x.manager.runningId() === null);
    const ready = (await x.store.get(id))!.events.find((e) => e.type === "plan_ready") as any;
    const hashes = { planHash: ready.planHash, baselineHash: ready.baselineHash };
    const integrity = executionPaths(x.env.root, id).integrity;
    const saved = readFileSync(integrity, "utf8");
    for (const broken of ["{}", "null", "[1]"]) {
      writeFileSync(integrity, broken);
      const r = await post(`/api/sessions/${id}/plan/approve`, hashes);
      expect(r.statusCode, broken).toBe(500);
      expect(r.json().error, broken).toMatch(/integrity\.json/);
    }
    writeFileSync(integrity, "{깨짐");
    const bad = await post(`/api/sessions/${id}/plan/approve`, hashes);
    expect(bad.statusCode).toBe(500);
    expect(bad.json().error).toMatch(/integrity\.json/);
    expect(bad.json().error).not.toContain("승인을 저장하지 못했습니다");
    writeFileSync(integrity, saved);
    expect((await post(`/api/sessions/${id}/plan/approve`, hashes)).statusCode).toBe(200);
    await waitFor(() => x.manager.runningId() === null);
    writeFileSync(join(executionPaths(x.env.root, id).candidate("a"), "changes.json"), "{깨짐");
    const res = await app.inject(`/api/sessions/${id}/changes`);
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/changes\.json/);
    // 문법은 맞지만 구조가 틀린 기록도 같은 오류 (화면이 files.length에서 깨지지 않게)
    for (const bad of ["{}", "null", '{"changesHash":"h","files":[{"path":1}]}']) {
      writeFileSync(join(executionPaths(x.env.root, id).candidate("a"), "changes.json"), bad);
      const r = await app.inject(`/api/sessions/${id}/changes`);
      expect(r.statusCode, bad).toBe(500);
      expect(r.json().error, bad).toMatch(/changes\.json/);
    }
    x.env.cleanup();
  });

  it.each([
    ["요구사항·결론 없음", { requirement: " " }],
    ["요구사항 4001자", { requirement: "가".repeat(4001) }],
    ["상대경로", { projectDir: "rel/dir" }],
    ["없는 폴더", { projectDir: "/nonexistent-comm-dir" }],
    ["Codex 구현자", { implementer: "codex" }],
    ["결론 없는 토론 세션", { fromSessionId: "nope" }],
  ])("시작 400: %s", async (_n, over) => {
    const x = await makeExec();
    const res = await post("/api/sessions", x.body(over));
    expect(res.statusCode).toBe(400);
    expect(x.claude.calls).toHaveLength(0);
    x.env.cleanup();
  });

  it("시작 400: 저장 루트가 원본과 겹침, 세션 기록 폴더가 원본 안(comm 자신)", async () => {
    const x = await makeExec();
    expect((await post("/api/sessions", x.body({ projectDir: x.env.base }))).statusCode).toBe(400);
    // comm 저장소 자신: 기록 폴더(data)가 원본 안
    const registry = await makeRegistry({ claude: quick("claude"), codex: quick("codex") });
    await registry.refresh();
    const inside = makeManager(registry, join(x.env.src, "comm"), { execRoot: x.env.root });
    app = buildApp({ manager: inside.manager, store: inside.store, agents: registry });
    const res = await post("/api/sessions", x.body());
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/세션 기록 폴더/);
    x.env.cleanup();
  });

  it("토론 결론으로 시작: 결론이 계획 프롬프트(stdin)에 들어간다", async () => {
    const x = await makeExec();
    const { id: from } = await x.manager.start({ topic: "t", participants: [{ agentId: "claude", role: "proposer" }, { agentId: "codex", role: "critic" }], rounds: 1 });
    await waitFor(() => x.manager.runningId() === null);
    const n = x.claude.calls.length;
    const res = await post("/api/sessions", x.body({ requirement: "", fromSessionId: from }));
    expect(res.statusCode).toBe(200);
    await waitFor(() => x.manager.runningId() === null);
    expect(x.claude.calls[n]!.prompt).toContain("토론 결론");
    expect((await x.store.get(res.json().id))!.meta.execution!.fromSessionId).toBe(from);
    x.env.cleanup();
  });
});
