import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { nanoid } from "nanoid";
import type { AdapterKind, AgentAdapter, AgentCapabilities, AgentConfig, AgentStatus } from "../types.ts";
import { ClaudeCliAgent } from "./claudeCli.ts";
import { CodexCliAgent } from "./codexCli.ts";
import { normalizeBaseUrl, OpenAICompatAgent, probeOpenAICompat } from "./openaiCompat.ts";

const ADAPTERS: AdapterKind[] = ["claude-cli", "codex-cli", "openai-compat"];
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** 사용자 입력 오류 (HTTP 400으로 돌려준다) */
export class AgentInputError extends Error {}
export type AdapterFactory = (cfg: AgentConfig) => AgentAdapter;
// 유니온마다 따로 Omit (그냥 Omit은 공통 필드만 남긴다)
type AgentFields = AgentConfig extends infer T ? (T extends unknown ? Omit<T, "id" | "builtin" | "hidden"> : never) : never;

export function defaultFactory(threadsDir: string): AdapterFactory {
  return (cfg) => {
    switch (cfg.adapter) {
      case "claude-cli":
        return new ClaudeCliAgent(cfg.id, cfg.model);
      case "codex-cli":
        return new CodexCliAgent(cfg.id, cfg.model);
      case "openai-compat":
        return new OpenAICompatAgent(cfg.id, { baseUrl: cfg.baseUrl, model: cfg.model, threadsDir });
    }
  };
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** 표시·연결 필드 검증. adapterFixed가 있으면 입력의 adapter 대신 그것을 쓴다(수정 시 종류 변경 불가). */
export function validateAgentInput(raw: unknown, adapterFixed?: AdapterKind): AgentFields | string {
  if (!raw || typeof raw !== "object") return "입력이 없습니다";
  const o = raw as Record<string, unknown>;
  const adapter = adapterFixed ?? (o.adapter as AdapterKind);
  if (!ADAPTERS.includes(adapter)) return `알 수 없는 종류: ${String(o.adapter)}`;
  const displayName = str(o.displayName);
  if (displayName.length < 1 || displayName.length > 30) return "이름은 1~30자여야 합니다";
  const avatar = str(o.avatar);
  if (avatar.length < 1 || avatar.length > 8) return "아바타는 1~8자여야 합니다";
  const color = str(o.color);
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) return "색은 #rrggbb 형식이어야 합니다";
  const model = str(o.model);
  if (model.length > 100) return "모델 이름은 100자 이내여야 합니다";
  const base = { displayName, avatar, color };
  if (adapter !== "openai-compat") return { ...base, adapter, ...(model ? { model } : {}) };
  if (!model) return "로컬 LLM은 모델 이름이 필요합니다";
  const baseUrl = normalizeBaseUrl(str(o.baseUrl));
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
  } catch {
    return "주소는 http:// 또는 https://로 시작해야 합니다";
  }
  return { ...base, adapter, baseUrl, model };
}

function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 20) || "agent";
}

/** 저장된 항목(id 포함) 검증. 실패하면 위치를 담아 throw. */
function parseStored(raw: unknown, i: number, where: string): AgentConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const fields = validateAgentInput(raw);
  if (typeof fields === "string") throw new Error(`${where}[${i}]: ${fields}`);
  if (typeof o.id !== "string" || !ID.test(o.id)) throw new Error(`${where}[${i}]: id 형식이 잘못됨`);
  return { id: o.id, ...fields, ...(o.hidden === true ? { hidden: true } : {}) } as AgentConfig;
}

/** 저장소 기본 agents.json (builtin). 스크립트(smoke·probe)도 쓴다. */
export function loadAgentConfigs(path: string): AgentConfig[] {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(raw)) throw new Error(`${path}은 배열이어야 합니다`);
  const out = raw.map((c, i) => ({ ...parseStored(c, i, path), builtin: true }) as AgentConfig);
  const seen = new Set<string>();
  for (const c of out) {
    if (seen.has(c.id)) throw new Error(`${path}: id 중복 ${c.id}`);
    seen.add(c.id);
  }
  return out;
}

/** 스크립트용 단일 어댑터 생성 */
export function createAdapter(cfg: AgentConfig, threadsDir = "data/llm-threads"): AgentAdapter {
  return defaultFactory(threadsDir)(cfg);
}

/**
 * 에이전트 목록(기본 + 사용자 등록)·어댑터·상태를 가진다.
 * 쓰기 규칙: 사용자 파일 저장(임시 파일 → rename)이 성공한 뒤에만 메모리를 바꾼다.
 * 삭제는 없다 — 숨김만 (기존 세션 화면이 그 에이전트의 이름·색을 계속 쓴다).
 */
export class AgentRegistry {
  private adapterMap = new Map<string, AgentAdapter>();
  private statuses = new Map<string, AgentStatus>();
  private inflight = new Map<string, Promise<void>>();
  private writing: Promise<unknown> = Promise.resolve(); // 변경(add·update)을 한 줄로 세운다

  private constructor(
    private builtin: AgentConfig[],
    private user: AgentConfig[],
    private userPath: string,
    private factory: AdapterFactory,
  ) {
    for (const c of [...builtin, ...user]) this.adapterMap.set(c.id, factory(c));
  }

  static async load(opts: { builtinPath: string; userPath: string; factory: AdapterFactory }): Promise<AgentRegistry> {
    const builtin = loadAgentConfigs(opts.builtinPath);
    let user: AgentConfig[] = [];
    let text: string | undefined;
    try {
      text = await readFile(opts.userPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${opts.userPath} 읽기 실패: ${(e as Error).message}`);
    }
    if (text !== undefined) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new Error(`${opts.userPath}: JSON이 깨졌습니다. 고치거나 지우고 다시 실행하세요`);
      }
      if (!Array.isArray(raw)) throw new Error(`${opts.userPath}은 배열이어야 합니다`);
      user = raw.map((c, i) => parseStored(c, i, opts.userPath));
      const seen = new Set(builtin.map((c) => c.id));
      for (const c of user) {
        if (seen.has(c.id)) throw new Error(`${opts.userPath}: id 중복 ${c.id}`);
        seen.add(c.id);
      }
    }
    return new AgentRegistry(builtin, user, opts.userPath, opts.factory);
  }

  configs(): AgentConfig[] {
    return [...this.builtin, ...this.user];
  }

  get(id: string): AgentConfig | undefined {
    return this.configs().find((c) => c.id === id);
  }

  /** 호출 시점 스냅숏: 실행 중 세션은 시작 때 받은 어댑터를 계속 쓴다 */
  adapters(): Record<string, AgentAdapter> {
    return Object.fromEntries(this.adapterMap);
  }

  capabilities(id: string): AgentCapabilities {
    return { readFiles: this.get(id)?.adapter !== "openai-compat" };
  }

  status(id: string): AgentStatus | undefined {
    return this.statuses.get(id);
  }

  /** 상태 재확인. 진행 중인 확인은 그 결과를 같이 기다린다(포커스·버튼이 겹쳐도 한 번만 실행). */
  async refresh(ids?: string[]): Promise<void> {
    const targets = ids ?? this.configs().map((c) => c.id);
    await Promise.all(targets.map((id) => this.refreshOne(id)));
  }

  private refreshOne(id: string): Promise<void> {
    const running = this.inflight.get(id);
    if (running) return running;
    const adapter = this.adapterMap.get(id);
    if (!adapter) return Promise.resolve();
    const p = adapter
      .checkStatus()
      .catch((e): AgentStatus => ({ state: "error", hint: e instanceof Error ? e.message : String(e) }))
      .then((s) => {
        // 확인 중 어댑터가 바뀌었으면(수정) 옛 결과를 버린다
        if (this.adapterMap.get(id) === adapter) this.statuses.set(id, s);
      })
      .finally(() => {
        if (this.inflight.get(id) === p) this.inflight.delete(id);
      });
    this.inflight.set(id, p);
    return p;
  }

  /**
   * 변경을 순서대로 실행한다. 목록은 반드시 잠금 안에서 만든다:
   * 밖에서 만들면 겹친 요청이 같은 옛 목록을 기준으로 저장해 앞 변경이 디스크에서 사라진다.
   */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writing.then(fn, fn);
    this.writing = run.catch(() => {});
    return run;
  }

  async add(raw: unknown): Promise<AgentConfig> {
    const fields = validateAgentInput(raw);
    if (typeof fields === "string") throw new AgentInputError(fields);
    const cfg = { id: `${slug(fields.displayName)}-${nanoid(6)}`, ...fields } as AgentConfig;
    await this.serialize(async () => {
      const list = [...this.user, cfg];
      await this.save(list);
      this.user = list;
      this.adapterMap.set(cfg.id, this.factory(cfg));
    });
    await this.refresh([cfg.id]);
    return cfg;
  }

  /** 표시·연결 필드와 hidden만 바꾼다. 종류(adapter)는 바꿀 수 없다. */
  async update(id: string, raw: unknown): Promise<AgentConfig> {
    const next = await this.serialize(() => this.applyUpdate(id, raw));
    await this.refresh([id]);
    return next;
  }

  private async applyUpdate(id: string, raw: unknown): Promise<AgentConfig> {
    if (this.builtin.some((c) => c.id === id)) throw new AgentInputError("기본 에이전트는 수정할 수 없습니다");
    const cur = this.user.find((c) => c.id === id);
    if (!cur) throw new AgentInputError(`없는 에이전트: ${id}`);
    const patch = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (patch.hidden !== undefined && typeof patch.hidden !== "boolean") throw new AgentInputError("hidden은 true/false여야 합니다");
    const { adapter: _a, id: _i, builtin: _b, hidden, ...rest } = patch;
    const fields = validateAgentInput({ ...cur, ...rest }, cur.adapter);
    if (typeof fields === "string") throw new AgentInputError(fields);
    const nextHidden = hidden === undefined ? cur.hidden : hidden;
    const next = { id, ...fields, ...(nextHidden ? { hidden: true } : {}) } as AgentConfig;
    const list = this.user.map((c) => (c.id === id ? next : c));
    await this.save(list);
    this.user = list;
    this.adapterMap.set(id, this.factory(next));
    this.statuses.delete(id);
    return next;
  }

  /** 저장 전 연결 테스트. 로컬 LLM은 모델 목록도 돌려준다(폼 선택지). */
  async test(raw: unknown): Promise<{ status: AgentStatus; models?: string[] }> {
    const fields = validateAgentInput({ displayName: "테스트", avatar: "?", color: "#000000", ...(raw && typeof raw === "object" ? raw : {}) });
    if (typeof fields === "string") throw new AgentInputError(fields);
    if (fields.adapter === "openai-compat") return probeOpenAICompat(fields.baseUrl, fields.model);
    return { status: await this.factory({ id: "__test__", ...fields } as AgentConfig).checkStatus() };
  }

  private async save(list: AgentConfig[]) {
    await mkdir(dirname(this.userPath), { recursive: true });
    const tmp = `${this.userPath}.${process.pid}.${nanoid(6)}.tmp`; // 요청마다 다른 임시 파일
    await writeFile(tmp, JSON.stringify(list, null, 2) + "\n");
    await rename(tmp, this.userPath);
  }
}
