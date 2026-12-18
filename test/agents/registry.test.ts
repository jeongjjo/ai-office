import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInputError, AgentRegistry, defaultFactory, loadAgentConfigs } from "../../server/agents/registry.ts";
import { ClaudeCliAgent } from "../../server/agents/claudeCli.ts";
import { CodexCliAgent } from "../../server/agents/codexCli.ts";
import { OpenAICompatAgent } from "../../server/agents/openaiCompat.ts";
import { FakeAgent } from "../../server/agents/fake.ts";
import type { AgentConfig } from "../../server/types.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "reg-"));
const fakes = new Map<string, FakeAgent>();
const factory = (cfg: AgentConfig) => {
  const a = new FakeAgent(cfg.id, () => []);
  fakes.set(cfg.id, a);
  return a;
};
const load = (userPath = join(tmp(), "agents.json")) => AgentRegistry.load({ builtinPath: "agents.json", userPath, factory });
const llama = { displayName: "Llama 3", avatar: "🦙", color: "#123456", adapter: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1/", model: "llama3" };

describe("loadAgentConfigs (기본 agents.json)", () => {
  it("claude·codex를 builtin으로 읽는다", () => {
    expect(loadAgentConfigs("agents.json").map((c) => [c.id, c.builtin])).toEqual([["claude", true], ["codex", true]]);
  });

  it("알 수 없는 adapter나 중복 id는 throw", () => {
    const p = join(tmp(), "a.json");
    writeFileSync(p, JSON.stringify([{ id: "x", displayName: "X", adapter: "nope", color: "#000000", avatar: "x" }]));
    expect(() => loadAgentConfigs(p)).toThrow();
    const a = { id: "x", displayName: "X", adapter: "claude-cli", color: "#000000", avatar: "x" };
    writeFileSync(p, JSON.stringify([a, a]));
    expect(() => loadAgentConfigs(p)).toThrow();
  });
});

describe("AgentRegistry", () => {
  it("사용자 파일이 없으면 기본 두 에이전트만", async () => {
    const r = await load();
    expect(r.configs().map((c) => c.id)).toEqual(["claude", "codex"]);
  });

  it("add: 저장·정규화·다시 load해도 유지", async () => {
    const userPath = join(tmp(), "agents.json");
    const r = await load(userPath);
    const c = await r.add(llama);
    expect(c.id).toMatch(/^llama3-[A-Za-z0-9_-]{6}$/);
    expect(c).toMatchObject({ adapter: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1", model: "llama3" });
    expect(c.builtin).toBeUndefined();
    expect(JSON.parse(readFileSync(userPath, "utf8"))).toHaveLength(1);
    const again = await load(userPath);
    expect(again.get(c.id)).toEqual(c);
    expect(again.configs().map((x) => x.id)).toEqual(["claude", "codex", c.id]);
  });

  it("add 후 그 에이전트 상태를 확인한다", async () => {
    const r = await load();
    const c = await r.add({ displayName: "Haiku", avatar: "🐇", color: "#abcdef", adapter: "claude-cli", model: "haiku" });
    expect(r.status(c.id)).toEqual({ state: "ok" });
  });

  it("CLI 빈 model은 제거, 한글 이름은 agent slug", async () => {
    const r = await load();
    const c = await r.add({ displayName: "클로드", avatar: "🤖", color: "#abcdef", adapter: "claude-cli", model: "" });
    expect("model" in c).toBe(false);
    expect(c.id).toMatch(/^agent-/);
  });

  it.each([
    ["색 형식", { ...llama, color: "red" }],
    ["baseUrl 프로토콜", { ...llama, baseUrl: "ftp://x" }],
    ["openai-compat model 없음", { ...llama, model: "" }],
    ["알 수 없는 adapter", { ...llama, adapter: "nope" }],
    ["이름 31자", { ...llama, displayName: "가".repeat(31) }],
  ])("검증 실패 → AgentInputError: %s", async (_n, raw) => {
    const r = await load();
    await expect(r.add(raw)).rejects.toBeInstanceOf(AgentInputError);
  });

  it("builtin은 수정 불가", async () => {
    const r = await load();
    await expect(r.update("claude", { hidden: true })).rejects.toBeInstanceOf(AgentInputError);
  });

  it("update: hidden·필드 반영, adapter는 바꾸지 않는다", async () => {
    const r = await load();
    const c = await r.add(llama);
    const u = await r.update(c.id, { hidden: true, adapter: "claude-cli", model: "qwen" });
    expect(u).toMatchObject({ id: c.id, adapter: "openai-compat", hidden: true, model: "qwen", displayName: "Llama 3" });
  });

  it("없는 id update → AgentInputError", async () => {
    const r = await load();
    await expect(r.update("nope", { hidden: true })).rejects.toBeInstanceOf(AgentInputError);
  });

  it("저장 실패 시 메모리 목록 불변", async () => {
    const dir = tmp();
    const userPath = join(dir, "agents.json");
    const r = await load(userPath);
    mkdirSync(userPath); // 같은 경로에 디렉터리 → rename 실패
    await expect(r.add(llama)).rejects.toThrow();
    expect(r.configs()).toHaveLength(2);
  });

  it("동시 add·update도 파일과 메모리가 일치한다 (마지막 저장이 앞 변경을 덮지 않음)", async () => {
    const userPath = join(tmp(), "agents.json");
    const r = await load(userPath);
    const first = await r.add(llama);
    await Promise.all([
      r.add({ ...llama, displayName: "B" }),
      r.add({ ...llama, displayName: "C" }),
      r.update(first.id, { hidden: true }),
    ]);
    const onDisk = JSON.parse(readFileSync(userPath, "utf8"));
    expect(onDisk).toHaveLength(3);
    expect(onDisk.find((c: any) => c.id === first.id).hidden).toBe(true);
    const again = await load(userPath);
    expect(again.configs().map((c) => c.id)).toEqual(r.configs().map((c) => c.id));
  });

  it("CLI 에이전트 모델을 빈 값으로 수정하면 모델 지정이 풀린다", async () => {
    const r = await load();
    const c = await r.add({ displayName: "Haiku", avatar: "🐇", color: "#abcdef", adapter: "claude-cli", model: "haiku" });
    const u = await r.update(c.id, { model: "" });
    expect("model" in u).toBe(false);
  });

  it("깨진 사용자 파일 → 경로를 담아 load 실패", async () => {
    const userPath = join(tmp(), "agents.json");
    writeFileSync(userPath, "{oops");
    await expect(load(userPath)).rejects.toThrow(userPath);
  });

  it("사용자 파일 항목이 builtin id와 겹치면 load 실패", async () => {
    const userPath = join(tmp(), "agents.json");
    writeFileSync(userPath, JSON.stringify([{ id: "claude", displayName: "C", avatar: "c", color: "#000000", adapter: "claude-cli" }]));
    await expect(load(userPath)).rejects.toThrow(userPath);
  });

  it("동시 refresh는 어댑터 확인을 한 번만 한다", async () => {
    const r = await load();
    const before = fakes.get("claude")!.statusChecks;
    await Promise.all([r.refresh(), r.refresh(["claude"])]);
    expect(fakes.get("claude")!.statusChecks - before).toBe(1);
    await r.refresh();
    expect(fakes.get("claude")!.statusChecks - before).toBe(2);
  });

  it("refresh 결과를 status로 돌려준다", async () => {
    const r = await load();
    fakes.get("codex")!.status = { state: "auth", hint: "x" };
    await r.refresh();
    expect(r.status("codex")).toEqual({ state: "auth", hint: "x" });
  });

  it("capabilities: 로컬 LLM만 파일 읽기 불가", async () => {
    const r = await load();
    const c = await r.add(llama);
    expect(r.capabilities(c.id)).toEqual({ readFiles: false });
    expect(r.capabilities("claude")).toEqual({ readFiles: true });
  });

  it("adapters()는 호출 시점 스냅숏, update하면 어댑터를 새로 만든다", async () => {
    const r = await load();
    const c = await r.add(llama);
    const snap = r.adapters();
    await r.update(c.id, { model: "qwen" });
    expect(r.adapters()[c.id]).not.toBe(snap[c.id]);
  });

  it("test: CLI 설정은 어댑터 checkStatus 결과", async () => {
    const r = await load();
    expect(await r.test({ displayName: "X", avatar: "x", color: "#000000", adapter: "codex-cli" })).toEqual({ status: { state: "ok" } });
  });

  it("test: 잘못된 입력 → AgentInputError", async () => {
    const r = await load();
    await expect(r.test({ adapter: "openai-compat" })).rejects.toBeInstanceOf(AgentInputError);
  });
});

describe("defaultFactory", () => {
  it("종류별 구현체", () => {
    const f = defaultFactory(tmp());
    const base = { displayName: "X", avatar: "x", color: "#000000" };
    expect(f({ ...base, id: "a", adapter: "claude-cli" })).toBeInstanceOf(ClaudeCliAgent);
    expect(f({ ...base, id: "b", adapter: "codex-cli" })).toBeInstanceOf(CodexCliAgent);
    expect(f({ ...base, id: "c", adapter: "openai-compat", baseUrl: "http://x/v1", model: "m" })).toBeInstanceOf(OpenAICompatAgent);
  });
});
