import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "./http.ts";
import { storagePaths } from "./paths.ts";
import { acquireLock, LockedError } from "./lock.ts";
import { SessionManager } from "./sessionManager.ts";
import { SessionStore } from "./store/sessionStore.ts";
import { AgentRegistry, defaultFactory } from "./agents/registry.ts";
import { demoAdapter } from "./agents/demo.ts";
import { DEFAULT_EXEC_ROOT } from "./execution/storage.ts";

const ROOT = join(import.meta.dirname, "..");
const PORT = Number(process.env.PORT ?? 4317);
const FAKE = process.env.COMM_FAKE === "1";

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
const agents = await AgentRegistry.load({
  builtinPath: join(ROOT, "agents.json"),
  userPath: paths.agentsFile,
  factory: FAKE ? (c) => demoAdapter(c) : defaultFactory(paths.threadsDir),
});
await agents.refresh();
const store = new SessionStore(paths.sessionsDir);
const interrupted = await store.markInterrupted();
const reconciled = await store.reconcileResults();
// 독립 라운드 동시 실행 상한: 1 또는 2 (그 외 값은 2). 메모리가 빠듯하면 1
const maxParallelTurns = process.env.COMM_MAX_PARALLEL === "1" ? 1 : 2;
// 데모 실행 기록·사본은 실제 실행 루트와 분리한다 (COMM_EXEC_ROOT가 있으면 그 아래)
const execRoot = FAKE ? join(process.env.COMM_EXEC_ROOT ?? DEFAULT_EXEC_ROOT, "demo") : undefined;
const manager = new SessionManager({ store, agents, workspaceRoot: paths.workspaceRoot, threadsDir: paths.threadsDir, maxParallelTurns, execRoot, sessionsDir: paths.sessionsDir });
// 남은 테스트 실행 정리 + 끝나지 않은 실행을 interrupted로 (잠금·markInterrupted 뒤, listen 전). 실패하면 테스트 실행만 막힌다
const checks = await manager.recoverChecks();
// 끝나지 않은 수정 1회를 interrupted로 (상태는 done이라 markInterrupted가 건드리지 않는다)
const fixes = await manager.recoverFixes();
const webDist = join(ROOT, "dist", "web");
const app = buildApp({ manager, store, agents, webDist: existsSync(webDist) ? webDist : undefined });

await app.listen({ port: PORT, host: "127.0.0.1" });
console.log(`comm 서버: http://127.0.0.1:${PORT}${FAKE ? ` (데모 모드, 기록: ${paths.sessionsDir})` : ""}`);
console.log(
  `에이전트: ${agents.configs().filter((c) => !c.hidden).map((c) => {
    const s = agents.status(c.id);
    if (!s) return `${c.id}=?`;
    return `${c.id}=${s.state === "ok" ? "OK" : `${s.state} (${s.hint})`}`;
  }).join(", ")}`,
);
if (interrupted) console.log(`중단된 세션 ${interrupted}개를 interrupted로 정리`);
const uncleaned = checks.results.filter((r) => !r.cleaned);
if (checks.results.length) console.log(`남은 테스트 실행 ${checks.results.length}개 정리 (실패 ${uncleaned.length}개${uncleaned.length ? ": 테스트 실행을 막음" : ""})`);
for (const r of uncleaned) console.log(`  ${r.id}/${r.runId}: ${r.reason}`);
if (checks.interrupted) console.log(`끝나지 않은 테스트 실행 ${checks.interrupted}개를 interrupted로 정리`);
if (fixes) console.log(`끝나지 않은 수정 ${fixes}개를 interrupted로 정리`);
if (reconciled) console.log(`확정되지 않은 결론 파일 ${reconciled}개를 기록 기준으로 복구`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    await manager.shutdown();
    await app.close();
    await releaseLock();
    process.exit(0);
  });
}
