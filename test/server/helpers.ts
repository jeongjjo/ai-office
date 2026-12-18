import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../server/sessionManager.ts";
import { SessionStore } from "../../server/store/sessionStore.ts";
import { loadAgentConfigs } from "../../server/agents/registry.ts";
import type { AgentAdapter, AgentEvent, AgentRunInput, AgentStatus } from "../../server/types.ts";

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
      input.signal.addEventListener("abort", () => resolve(false), { once: true });
    });
    if (!released) {
      yield { type: "error", message: "중단됨" };
      return;
    }
    yield { type: "final", text: this.deltas.join("") };
  }
}

export function makeManager(adapters: Record<string, AgentAdapter>) {
  const root = mkdtempSync(join(tmpdir(), "mgr-"));
  const store = new SessionStore(join(root, "data"));
  const manager = new SessionManager({ store, adapters, agentConfigs: cfgs, workspaceRoot: join(root, "ws"), turnTimeoutMs: 5000 });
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
