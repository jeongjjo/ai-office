/**
 * 실제 claude / codex CLI로 1라운드 토론을 돌려본다. (구독 사용량 소모 — 수동 실행 전용)
 *   npx tsx scripts/smoke.ts ["주제"] [--followup "후속 질문"]
 * --followup: 1라운드 세션 후 같은 CLI 세션을 resume해 후속 1라운드 + 누적 결론까지 확인한다.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter, loadAgentConfigs } from "../server/agents/registry.ts";
import { assignSlots } from "../server/orchestrator/participants.ts";
import { runSession } from "../server/orchestrator/runSession.ts";
import { restoreHistory } from "../server/orchestrator/history.ts";
import { SUMMARY_SECTIONS } from "../server/orchestrator/prompts.ts";
import type { AgentAdapter, AgentRunInput, SessionEvent } from "../server/types.ts";

const args = process.argv.slice(2);
const fi = args.indexOf("--followup");
const followup = fi >= 0 ? args[fi + 1] : undefined;
const topic = (fi === 0 ? undefined : args[0]) ?? "팀 회의를 30분 안에 끝내는 규칙 3가지";

const cfgs = loadAgentConfigs(join(import.meta.dirname, "..", "agents.json"));
const participants = assignSlots([{ agentId: "claude", role: "proposer" }, { agentId: "codex", role: "critic" }], cfgs);
// 각 호출의 resumeId를 기록해 후속 구간에서 resume됐는지(폴백 없이) 확인한다
const calls: { agentId: string; resumeId?: string }[] = [];
const adapters: Record<string, AgentAdapter> = Object.fromEntries(
  cfgs.map((c) => {
    const real = createAdapter(c);
    return [c.id, { id: c.id, run: (i: AgentRunInput) => (calls.push({ agentId: c.id, resumeId: i.resumeId }), real.run(i)), checkStatus: () => real.checkStatus() }];
  }),
);
const workspaceDir = mkdtempSync(join(tmpdir(), "comm-smoke-"));
const events: SessionEvent[] = [];
const resumeIds: Record<string, string> = {};
const started = Date.now();
const emit = (e: SessionEvent) => {
  const t = ((Date.now() - started) / 1000).toFixed(1);
  if (e.type === "text_delta") return;
  events.push(e);
  if (e.type === "turn_end" || e.type === "session_end") console.log(`[${t}s] ${e.type}`, JSON.stringify(e).slice(0, 200));
  else console.log(`[${t}s]`, JSON.stringify(e).slice(0, 160));
};
const base = { topic, participants, rounds: 1, adapters, workspaceDir, signal: new AbortController().signal, emit, onResume: (s: string, r: string) => (resumeIds[s] = r) };

function report(r: { status: string; result?: string }) {
  console.log("\n===== 결론 =====\n" + (r.result ?? ""));
  console.log(`\nstatus: ${r.status}`);
  console.log(`섹션 헤더 모두 포함: ${SUMMARY_SECTIONS.every((h) => r.result?.includes(h))}`);
}

const r1 = await runSession(base);
report(r1);
if (followup && r1.status === "done") {
  const history = restoreHistory(events, participants);
  const from = calls.length;
  console.log(`\n===== 후속 질문: ${followup} (resumeIds ${JSON.stringify(resumeIds)}) =====`);
  const r2 = await runSession({ ...base, resume: { question: followup, history, resumeIds: { ...resumeIds } } });
  report(r2);
  const fc = calls.slice(from);
  console.log(`후속 호출 resume 여부: ${fc.map((c) => `${c.agentId}=${c.resumeId ? "resume" : "새 세션"}`).join(", ")}`);
  console.log(`폴백 없음(모두 resume): ${fc.every((c) => c.resumeId)}`);
}
