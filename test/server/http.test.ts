import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/http.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import { cfgs, GateAgent, input, makeManager, waitFor } from "./helpers.ts";
import type { FastifyInstance } from "fastify";
import { request } from "node:http";

const quick = (id: string) => new FakeAgent(id, () => [{ type: "text_delta", text: id }, { type: "final", text: id }]);
let app: FastifyInstance;
afterEach(async () => app?.close());

function make(adapters = { claude: quick("claude"), codex: quick("codex") } as any, availability = { claude: true, codex: true }) {
  const m = makeManager(adapters);
  app = buildApp({ manager: m.manager, store: m.store, agentConfigs: cfgs, availability });
  return m;
}

describe("HTTP API", () => {
  it("GET /api/agents: 설정 + available", async () => {
    make(undefined, { claude: true, codex: false });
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
    make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: body });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBeTruthy();
  });

  it("사용 불가 에이전트로 시작하면 400", async () => {
    make(undefined, { claude: true, codex: false });
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: input() });
    expect(res.statusCode).toBe(400);
  });

  it("실행 중 두 번째 POST는 409, stop 후 목록에 stopped", async () => {
    const gate = new GateAgent("claude");
    const { manager } = make({ claude: gate, codex: quick("codex") });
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
    const m = make();
    const { id } = await m.manager.start(input());
    await waitFor(() => m.manager.runningId() === null);
    await m.manager.shutdown();
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: `/api/sessions/${id}/followups`, payload: { question: "q", rounds: 1 } })).statusCode).toBe(503);
  });

  it("DNS 리바인딩 방지: 로컬이 아닌 Host·Origin은 403", async () => {
    make();
    expect((await app.inject({ url: "/api/agents", headers: { host: "evil.example:4317" } })).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/agents", headers: { host: "127.0.0.1:4317", origin: "http://evil.example" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/sessions", headers: { host: "localhost:4317", origin: "null" }, payload: input() })).statusCode).toBe(403);
  });
  it.each([
    [{ host: "127.0.0.1:4317" }],
    [{ host: "localhost:5173", origin: "http://localhost:5173" }],
    [{ host: "[::1]:4317", origin: "http://[::1]:4317" }],
  ])("로컬 Host·Origin은 허용 %o", async (headers) => {
    make();
    expect((await app.inject({ url: "/api/agents", headers })).statusCode).toBe(200);
  });

  it("GET /api/sessions/:id 404 / 200", async () => {
    const { manager } = make();
    expect((await app.inject("/api/sessions/nope")).statusCode).toBe(404);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.meta.status).toBe("done");
  });

  it("끝난 세션 SSE: data 줄로 리플레이 후 응답 종료", async () => {
    const { manager } = make();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => manager.runningId() === null);
    const res = await app.inject(`/api/sessions/${id}/events`);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const events = res.body.split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)));
    expect(events[0].type).toBe("session_start");
    expect(events.at(-1).type).toBe("session_end");
  });

  it("없는 세션 SSE는 404", async () => {
    make();
    expect((await app.inject("/api/sessions/nope/events")).statusCode).toBe(404);
  });

describe("HTTP API 참고 폴더", () => {
  it.each([
    ["상대경로", "relative/dir"],
    ["없는 경로", "/no/such/dir/xyz"],
    ["파일", "/etc/hosts"],
    ["문자열 아님", 123],
  ])("referenceDir 400: %s", async (_n, referenceDir) => {
    make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), referenceDir } });
    expect(res.statusCode).toBe(400);
  });

  it("유효한 폴더면 세션 메타에 저장된다", async () => {
    const { manager } = make();
    const dir = process.cwd();
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), referenceDir: dir } })).json();
    await waitFor(() => manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${id}`)).json();
    expect(rec.meta.referenceDir).toBe(dir);
  });
});
});

describe("POST /api/sessions/:id/followups", () => {
  async function done(availability = { claude: true, codex: true }, adapters?: any) {
    const m = make(adapters, availability);
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    await waitFor(() => m.manager.runningId() === null);
    return { ...m, id, availability };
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
    const m = make({ claude: gate, codex: quick("codex") });
    const { id } = (await app.inject({ method: "POST", url: "/api/sessions", payload: input() })).json();
    expect((await post(id, { question: "q", rounds: 1 })).statusCode).toBe(409);
    m.manager.stop(id);
    await waitFor(() => m.manager.runningId() === null);
  });

  it("참가자 에이전트가 사용 불가면 400", async () => {
    const { id, availability } = await done();
    availability.codex = false;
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
  const m = make();
  const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), topic: "가".repeat(4000) } });
  expect(res.statusCode).toBe(200);
  await waitFor(() => m.manager.runningId() === null);
});

describe("SSE 연결 종료", () => {
  it("구독이 끝나기 전에 연결이 닫혀도 구독을 해제한다 (리스너·ping 누수 방지)", async () => {
    const m = make();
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
    const m = make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: consensusInput() });
    expect(res.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    const rec = (await app.inject(`/api/sessions/${res.json().id}`)).json();
    expect(rec.meta).toMatchObject({ rounds: 10, untilConsensus: true });
  });

  it("unlimited: true면 합의 모드 + meta rounds 50, boolean이 아니면 400", async () => {
    const m = make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...consensusInput(), unlimited: true } });
    expect(res.statusCode).toBe(200);
    await waitFor(() => m.manager.runningId() === null);
    expect((await app.inject(`/api/sessions/${res.json().id}`)).json().meta).toMatchObject({ rounds: 50, untilConsensus: true });
    expect((await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), unlimited: "yes" } })).statusCode).toBe(400);
  });

  it("untilConsensus가 boolean이 아니면 400", async () => {
    make();
    const res = await app.inject({ method: "POST", url: "/api/sessions", payload: { ...input(), untilConsensus: "yes" } });
    expect(res.statusCode).toBe(400);
  });

  it("후속 질문도 untilConsensus 허용, 잘못된 값 400", async () => {
    const m = make();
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
    const m = make({ claude: gate, codex: quick("codex") });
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
