import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "./http.ts";
import { storagePaths } from "./paths.ts";
import { acquireLock, LockedError } from "./lock.ts";
import { SessionManager } from "./sessionManager.ts";
import { SessionStore } from "./store/sessionStore.ts";
import { checkAvailability, createAdapter, loadAgentConfigs } from "./agents/registry.ts";
import { demoAdapter } from "./agents/demo.ts";

const ROOT = join(import.meta.dirname, "..");
const PORT = Number(process.env.PORT ?? 4317);
const FAKE = process.env.COMM_FAKE === "1";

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
