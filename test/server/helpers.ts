import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../server/sessionManager.ts";
import { SessionStore } from "../../server/store/sessionStore.ts";
import { AgentRegistry, loadAgentConfigs } from "../../server/agents/registry.ts";
import type { AgentAdapter, AgentConfig, AgentEvent, AgentRunInput, AgentStatus } from "../../server/types.ts";
import { FakeAgent } from "../../server/agents/fake.ts";

export const cfgs = loadAgentConfigs("agents.json");

/** 델타를 낸 뒤 release()가 호출될 때까지(또는 abort까지) 멈추는 어댑터 */
export class GateAgent implements AgentAdapter {
  private releaseFns: (() => void)[] = [];
  calls = 0;
  status: AgentStatus = { state: "ok" };
  async checkStatus(): Promise<AgentStatus> {
    return this.status;
  }
  constructor(public id: string, private deltas: string[] = ["안녕", "하세요"]) {}
  release() {
    this.releaseFns.splice(0).forEach((f) => f());
  }
  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    this.calls++;
    yield { type: "status", state: "thinking" };
    for (const d of this.deltas) yield { type: "text_delta", text: d };
    const released = await new Promise<boolean>((resolve) => {
      this.releaseFns.push(() => resolve(true));
      if (input.signal.aborted) resolve(false);
      input.signal.addEventListener("abort", () => resolve(false), { once: true });
    });
    if (!released) {
      yield { type: "error", message: "중단됨" };
      return;
    }
    yield { type: "final", text: this.deltas.join("") };
  }
}

type Source = Pick<AgentRegistry, "configs" | "adapters">;

/** 어댑터 맵 또는 레지스트리로 매니저를 만든다 */
export function makeManager(agents: Record<string, AgentAdapter> | Source, root = mkdtempSync(join(tmpdir(), "mgr-")), extra: { execRoot?: string; implementTimeoutMs?: number } = {}) {
  const store = new SessionStore(join(root, "data"));
  const source: Source =
    typeof (agents as Source).adapters === "function" ? (agents as Source) : { configs: () => cfgs, adapters: () => agents as Record<string, AgentAdapter> };
  const manager = new SessionManager({ store, agents: source, workspaceRoot: join(root, "ws"), threadsDir: join(root, "threads"), turnTimeoutMs: 5000, sessionsDir: join(root, "data"), ...extra });
  return { store, manager, root };
}

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const input = (rounds = 1) => ({
  topic: "주제",
  participants: [{ agentId: "claude", role: "proposer" as const }, { agentId: "codex", role: "critic" as const }],
  rounds,
});

/** 기본 agents.json + 임시 사용자 파일. 어댑터는 id로 adapters에서 찾고, 새로 등록된 것은 makeExtra로 만든다. */
export async function makeRegistry(adapters: Record<string, AgentAdapter>, makeExtra?: (cfg: AgentConfig) => AgentAdapter) {
  const userPath = join(mkdtempSync(join(tmpdir(), "reg-")), "agents.json");
  return AgentRegistry.load({
    builtinPath: "agents.json",
    userPath,
    factory: (cfg) => adapters[cfg.id] ?? makeExtra?.(cfg) ?? (adapters[cfg.id] = new FakeAgent(cfg.id, () => [{ type: "final", text: cfg.id }])),
  });
}

/** 같은 저장소 폴더로 새 매니저(서버 재시작 흉내). 어댑터 없음 */
export const makeManagerAt = (root: string) => makeManager({}, root);
