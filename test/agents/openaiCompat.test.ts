import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { normalizeBaseUrl, OpenAICompatAgent, probeOpenAICompat } from "../../server/agents/openaiCompat.ts";
import type { AgentEvent, AgentRunInput } from "../../server/types.ts";

type Handler = (req: IncomingMessage, body: any, res: ServerResponse) => void;
let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? (server.closeAllConnections(), server.close(() => r())) : r())));

/** 가짜 OpenAI 호환 서버. 받은 chat 요청 본문을 기록한다. */
async function fake(handler: Handler): Promise<{ baseUrl: string; bodies: any[] }> {
  const bodies: any[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      if (body) bodies.push(body);
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return { baseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`, bodies };
}

const sse = (res: ServerResponse, chunks: string[], done = true) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: c } }] })}\n\n`);
  if (done) res.write("data: [DONE]\n\n");
  res.end();
};

const input = (patch: Partial<AgentRunInput> = {}): AgentRunInput => ({
  prompt: "질문", systemPrompt: "시스템", cwd: tmpdir(), mode: "discuss", signal: new AbortController().signal, ...patch,
});
async function collect(it: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const threads = () => mkdtempSync(join(tmpdir(), "threads-"));

describe("normalizeBaseUrl", () => {
  it("공백·끝 슬래시 제거", () => {
    expect(normalizeBaseUrl("http://h:1/v1/ ")).toBe("http://h:1/v1");
    expect(normalizeBaseUrl(" http://h:1/v1//")).toBe("http://h:1/v1");
  });
});

describe("probeOpenAICompat", () => {
  const models = (ids: string[]): Handler => (req, _b, res) => {
    expect(req.url).toBe("/v1/models");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
  };

  it("모델이 목록에 있으면 ok + 목록", async () => {
    const { baseUrl } = await fake(models(["llama3"]));
    expect(await probeOpenAICompat(baseUrl, "llama3")).toEqual({ status: { state: "ok" }, models: ["llama3"] });
  });

  it("Ollama 태그(:latest)가 붙은 id도 같은 모델로 인정", async () => {
    const { baseUrl } = await fake(models(["llama3:latest"]));
    expect((await probeOpenAICompat(baseUrl, "llama3")).status).toEqual({ state: "ok" });
  });

  it("모델 없음 → no_model + pull 안내", async () => {
    const { baseUrl } = await fake(models(["llama3"]));
    const r = await probeOpenAICompat(baseUrl, "qwen");
    expect(r.status).toEqual({ state: "no_model", hint: "모델이 없음 — 예: ollama pull qwen" });
    expect(r.models).toEqual(["llama3"]);
  });

  it("model 생략 → 연결만 확인", async () => {
    const { baseUrl } = await fake(models(["a"]));
    expect((await probeOpenAICompat(baseUrl)).status).toEqual({ state: "ok" });
  });

  it("연결 거부 → unreachable", async () => {
    const r = await probeOpenAICompat("http://127.0.0.1:9/v1", "x");
    expect(r.status.state).toBe("unreachable");
    expect(r.status.state !== "ok" && r.status.hint).toContain("ollama serve");
  });

  it("500 → error", async () => {
    const { baseUrl } = await fake((_r, _b, res) => res.writeHead(500).end("oops"));
    expect((await probeOpenAICompat(baseUrl, "x")).status.state).toBe("error");
  });
});

describe("OpenAICompatAgent.run", () => {
  it("첫 턴: 델타 스트리밍 → final + 기록 파일 생성", async () => {
    const { baseUrl, bodies } = await fake((_r, _b, res) => sse(res, ["안", "녕"]));
    const dir = threads();
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "llama3", threadsDir: dir }).run(input()));
    expect(events.slice(0, 3)).toEqual([
      { type: "status", state: "thinking" },
      { type: "text_delta", text: "안" },
      { type: "text_delta", text: "녕" },
    ]);
    const final = events[3] as Extract<AgentEvent, { type: "final" }>;
    expect(final).toMatchObject({ type: "final", text: "안녕" });
    expect(bodies[0]).toMatchObject({ model: "llama3", stream: true, messages: [{ role: "system", content: "시스템" }, { role: "user", content: "질문" }] });
    const saved = JSON.parse(readFileSync(join(dir, `${final.resumeId}.json`), "utf8"));
    expect(saved.messages.at(-1)).toEqual({ role: "assistant", content: "안녕" });
  });

  it("resume: 기록을 이어 붙여 보내고 같은 resumeId를 돌려준다", async () => {
    const { baseUrl, bodies } = await fake((_r, _b, res) => sse(res, ["답"]));
    const agent = new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() });
    const first = (await collect(agent.run(input()))).at(-1) as any;
    const second = (await collect(agent.run(input({ prompt: "다음", resumeId: first.resumeId })))).at(-1) as any;
    expect(bodies[1].messages.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(bodies[1].messages.at(-1).content).toBe("다음");
    expect(second).toMatchObject({ type: "final", resumeId: first.resumeId });
  });

  it("기록 파일 없음 → 요청 없이 error (runSession 폴백이 전체 기록으로 새로 시작)", async () => {
    const { baseUrl, bodies } = await fake((_r, _b, res) => sse(res, ["x"]));
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() }).run(input({ resumeId: "gone" })));
    expect(events.at(-1)).toMatchObject({ type: "error" });
    expect((events.at(-1) as any).message).toContain("대화 기록 없음");
    expect(bodies).toHaveLength(0);
  });

  it("경로 조작 resumeId → error", async () => {
    const { baseUrl } = await fake((_r, _b, res) => sse(res, ["x"]));
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() }).run(input({ resumeId: "../x" })));
    expect(events.at(-1)).toMatchObject({ type: "error" });
  });

  it("threadScope: 새 기록은 threadsDir/<scope>/에 저장하고 그 안에서 이어간다", async () => {
    const { baseUrl, bodies } = await fake((_r, _b, res) => sse(res, ["답"]));
    const dir = threads();
    const agent = new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: dir });
    const first = (await collect(agent.run(input({ threadScope: "sess1" })))).at(-1) as any;
    expect(existsSync(join(dir, "sess1", `${first.resumeId}.json`))).toBe(true);
    expect(existsSync(join(dir, `${first.resumeId}.json`))).toBe(false);
    await collect(agent.run(input({ threadScope: "sess1", prompt: "다음", resumeId: first.resumeId })));
    expect(bodies[1].messages.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "user"]);
  });

  it("threadScope resume: 범위 폴더에 없으면 옛 위치(threadsDir/<id>.json)에서 읽고 범위 폴더에 저장", async () => {
    const { baseUrl, bodies } = await fake((_r, _b, res) => sse(res, ["답"]));
    const dir = threads();
    const agent = new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: dir });
    const legacy = (await collect(agent.run(input()))).at(-1) as any;
    await collect(agent.run(input({ threadScope: "old", prompt: "다음", resumeId: legacy.resumeId })));
    expect(bodies[1].messages).toHaveLength(4);
    expect(existsSync(join(dir, "old", `${legacy.resumeId}.json`))).toBe(true);
  });

  it("잘못된 threadScope → 요청 없이 error", async () => {
    const { baseUrl, bodies } = await fake((_r, _b, res) => sse(res, ["x"]));
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() }).run(input({ threadScope: "../x" })));
    expect(events.at(-1)).toMatchObject({ type: "error" });
    expect(bodies).toHaveLength(0);
  });

  it("HTTP 404 → error에 상태 코드와 본문", async () => {
    const { baseUrl } = await fake((_r, _b, res) => res.writeHead(404).end("model not found"));
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() }).run(input()));
    const msg = (events.at(-1) as any).message;
    expect(msg).toContain("HTTP 404");
    expect(msg).toContain("model not found");
  });

  it("스트림 도중 연결 끊김 → error, 기록 파일 미생성", async () => {
    const { baseUrl } = await fake((_r, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "반" } }] })}\n\n`);
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const dir = threads();
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: dir }).run(input()));
    expect(events.at(-1)?.type).toBe("error");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("[DONE] 없이 정상 종료해도 텍스트가 있으면 final", async () => {
    const { baseUrl } = await fake((_r, _b, res) => sse(res, ["끝"], false));
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() }).run(input()));
    expect(events.at(-1)).toMatchObject({ type: "final", text: "끝" });
  });

  it("abort → final 없이 끝나고 기록 파일 미생성", async () => {
    const { baseUrl } = await fake((_r, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`);
    });
    const dir = threads();
    const ac = new AbortController();
    const events: AgentEvent[] = [];
    for await (const e of new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: dir }).run(input({ signal: ac.signal }))) {
      events.push(e);
      if (e.type === "text_delta") ac.abort();
    }
    expect(events.some((e) => e.type === "final")).toBe(false);
    expect(existsSync(dir) && readdirSync(dir)).toEqual([]);
  });

  it("delta.reasoning(생각하는 모델)은 텍스트에 넣지 않는다", async () => {
    const { baseUrl } = await fake((_r, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "음..." } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "답" } }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
    const events = await collect(new OpenAICompatAgent("l", { baseUrl, model: "m", threadsDir: threads() }).run(input()));
    expect(events.at(-1)).toMatchObject({ type: "final", text: "답" });
  });
});
