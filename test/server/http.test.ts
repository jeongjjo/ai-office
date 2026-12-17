import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/http.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import { cfgs, GateAgent, input, makeManager, waitFor } from "./helpers.ts";
import type { FastifyInstance } from "fastify";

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
