/**
 * 실제 claude / codex CLI로 1라운드 토론을 돌려본다. (구독 사용량 소모 — 수동 실행 전용)
 *   npx tsx scripts/smoke.ts ["주제"]
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, loadAgentConfigs } from "../server/agents/registry.ts";
import { assignSlots } from "../server/orchestrator/participants.ts";
import { runSession } from "../server/orchestrator/runSession.ts";
import { SUMMARY_SECTIONS } from "../server/orchestrator/prompts.ts";

const cfgs = loadAgentConfigs(join(import.meta.dirname, "..", "agents.json"));
const participants = assignSlots([{ agentId: "claude", role: "proposer" }, { agentId: "codex", role: "critic" }], cfgs);
const started = Date.now();
const r = await runSession({
  topic: process.argv[2] ?? "팀 회의를 30분 안에 끝내는 규칙 3가지",
  participants,
  rounds: 1,
  adapters: Object.fromEntries(cfgs.map((c) => [c.id, createAdapter(c)])),
  workspaceDir: mkdtempSync(join(tmpdir(), "comm-smoke-")),
  signal: new AbortController().signal,
  emit: (e) => {
    const t = ((Date.now() - started) / 1000).toFixed(1);
    if (e.type === "text_delta") return;
    if (e.type === "turn_end" || e.type === "session_end") console.log(`[${t}s] ${e.type}`, JSON.stringify(e).slice(0, 200));
    else console.log(`[${t}s]`, JSON.stringify(e).slice(0, 160));
  },
});
console.log("\n===== 결론 =====\n" + (r.result ?? ""));
console.log(`\nstatus: ${r.status}`);
console.log(`섹션 헤더 모두 포함: ${SUMMARY_SECTIONS.every((h) => r.result?.includes(h))}`);
