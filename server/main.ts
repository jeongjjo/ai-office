import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "./http.ts";
import { storagePaths } from "./paths.ts";
import { acquireLock, LockedError } from "./lock.ts";
import { SessionManager } from "./sessionManager.ts";
import { SessionStore } from "./store/sessionStore.ts";
import { checkAvailability, createAdapter, loadAgentConfigs } from "./agents/registry.ts";
import { FakeAgent } from "./agents/fake.ts";
import type { AgentAdapter, AgentConfig, AgentEvent } from "./types.ts";

const ROOT = join(import.meta.dirname, "..");
const PORT = Number(process.env.PORT ?? 4317);
const FAKE = process.env.COMM_FAKE === "1";

/** COMM_FAKE=1: 실제 CLI 대신 지연 있는 가짜 발언으로 UI를 확인하는 데모 모드 */
function demoAdapter(cfg: AgentConfig): AgentAdapter {
  return new FakeAgent(cfg.id, (input, n) => {
    const text = input.prompt.includes("## 결론 요약")
      ? "## 결론 요약\n데모 결론입니다.\n\n## 근거\n- 데모 근거\n\n## 남은 이견\n- 없음\n\n## 다음 액션\n- 실제 CLI로 실행해보기"
      : `**${cfg.displayName}** 데모 발언 #${n + 1}. 이 문장은 스트리밍처럼 조금씩 나타납니다. 실제 실행에서는 CLI 응답이 여기에 표시됩니다.`;
    const chunks = text.match(/.{1,12}/gs) ?? [text];
    const events: AgentEvent[] = [
      { type: "status", state: "thinking" },
      { type: "status", state: "tool", detail: "웹 검색" },
      ...chunks.map((c) => ({ type: "text_delta" as const, text: c })),
      { type: "final", text, resumeId: `demo-${cfg.id}` },
    ];
    return events;
  }, 120);
}

const agentConfigs = loadAgentConfigs(join(ROOT, "agents.json"));
const availability = FAKE
  ? Object.fromEntries(agentConfigs.map((c) => [c.id, true]))
  : await checkAvailability(agentConfigs);
const adapters = Object.fromEntries(agentConfigs.map((c) => [c.id, FAKE ? demoAdapter(c) : createAdapter(c)]));

const paths = storagePaths(ROOT, FAKE);
// 중단 세션 정리(markInterrupted)보다 먼저: 다른 서버가 이 저장소를 쓰는 중이면 건드리지 않고 끝낸다
let releaseLock: () => Promise<void>;
try {
  releaseLock = await acquireLock(paths.sessionsDir);
} catch (e) {
  if (e instanceof LockedError) {
    console.error(`${e.message}. 그 서버를 끄고 다시 실행하세요. (실제 서버를 둔 채 데모를 띄우려면 COMM_FAKE=1 PORT=<다른 포트>)`);
    process.exit(1);
  }
  throw e;
}
const store = new SessionStore(paths.sessionsDir);
const interrupted = await store.markInterrupted();
const reconciled = await store.reconcileResults();
const manager = new SessionManager({ store, adapters, agentConfigs, workspaceRoot: paths.workspaceRoot });
const webDist = join(ROOT, "dist", "web");
const app = buildApp({ manager, store, agentConfigs, availability, webDist: existsSync(webDist) ? webDist : undefined });

await app.listen({ port: PORT, host: "127.0.0.1" });
console.log(`comm 서버: http://127.0.0.1:${PORT}${FAKE ? ` (데모 모드, 기록: ${paths.sessionsDir})` : ""}`);
console.log(`에이전트: ${agentConfigs.map((c) => `${c.id}=${availability[c.id] ? "OK" : "사용 불가"}`).join(", ")}`);
if (interrupted) console.log(`중단된 세션 ${interrupted}개를 interrupted로 정리`);
if (reconciled) console.log(`확정되지 않은 결론 파일 ${reconciled}개를 기록 기준으로 복구`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    await manager.shutdown();
    await app.close();
    await releaseLock();
    process.exit(0);
  });
}
