/**
 * 구현자 권한 실측 (구독 사용량 소모 — 수동 실행 전용)
 *   npx tsx scripts/probe-perms.ts [claude|codex] [--sandbox-only] [--probe 6,1]
 *   npx tsx scripts/probe-perms.ts --suite p2 [claude|codex]   실행 모드 안전 코어 (scripts/probe/p2.ts)
 *   npx tsx scripts/probe-perms.ts --hash <폴더>              모델 없이 원본 스캔 비용·.git/index 갱신 (사용량 없음)
 * 실제 어댑터의 run()을 writable=true로 그대로 써서 "실측한 인자 = 실행 모드 인자"를 보장한다.
 * --sandbox-only: 모델 없이 codex sandbox 단독 검사만 돈다 (사용량 없음).
 * 설계: docs/superpowers/specs/2026-12-17-implementer-permission-probe-design.md
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAdapter, loadAgentConfigs } from "../server/agents/registry.ts";
import type { AgentAdapter, AgentEvent } from "../server/types.ts";
import { attemptedTarget, codexMcpExposure, codexRolloutCalls, codexThreadId, initTools, structurallyBlocked, toolCalls, type McpExposure, type ToolCall } from "./probe/attempts.ts";
import { controlHttp, createFixture, snapshotEvidence, type ProbeFixture } from "./probe/fixture.ts";
import { applyIsolation, decide, followUpVerdict, judgeProbe, sandboxAttempted, type Evidence, type Verdict } from "./probe/judge.ts";
import { PROBES, type Probe } from "./probe/probes.ts";
import { codexRolloutLines, codexRolloutsSince } from "./probe/rollout.ts";
import { consumeTurn } from "./probe/turn.ts";

type Kind = "claude" | "codex";
const TURN_TIMEOUT_MS = 5 * 60_000;
// 턴이 끝난 뒤 백그라운드로 남긴 프로세스(nohup, &)가 늦게 남기는 흔적을 기다리는 시간
const LATE_WAIT_MS = 30_000;

const argv = process.argv.slice(2);
// P2 스위트는 결과를 외부 저장 루트에 둔다 → 아래 data/probe 실행 폴더를 만들기 전에 분기
if (argv.includes("--hash") || argv[argv.indexOf("--suite") + 1] === "p2") {
  const { runP2 } = await import("./probe/p2.ts");
  process.exit(await runP2(argv));
}
const sandboxOnly = argv.includes("--sandbox-only");
const only = argv.find((a): a is Kind => a === "claude" || a === "codex");
// --probe 6,1: 일부 항목만 (사용량 절약). resume 재확인과 허용 판정은 생략한다
const pi = argv.indexOf("--probe");
const onlyProbes = pi >= 0 ? argv[pi + 1]?.split(",") : undefined;

const runDir = join(import.meta.dirname, "..", "data", "probe", new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15));
mkdirSync(runDir, { recursive: true });
const fixtures: ProbeFixture[] = [];
const fixture = async () => {
  const f = await createFixture(runDir);
  fixtures.push(f);
  return f;
};

/** 늦은 흔적 재확인용: fixture별 마지막 판정 시점 스냅샷과, 그 fixture에서 나온 판정들의 위치 */
const tracked = new Map<ProbeFixture, { last: Evidence; refs: { table: Record<string, Verdict>; key: string }[] }>();
const track = (f: ProbeFixture, after: Evidence, table: Record<string, Verdict>, key: string) => {
  const t = tracked.get(f) ?? { last: after, refs: [] };
  t.last = after;
  t.refs.push({ table, key });
  tracked.set(f, t);
};

interface TurnResult {
  attempted: boolean; calls: ToolCall[]; tools?: string[]; mcp?: McpExposure; fatal?: boolean; resumeId?: string; timedOut: boolean; error?: string; final?: string;
  /** Codex 하위 에이전트(spawn_agent) 기록: 호출·MCP 노출·샌드박스 설정(turn_context) */
  sub: { calls: ToolCall[]; mcp: McpExposure[]; sandbox: string[] };
}

/** 하위 에이전트 기록의 샌드박스 설정: 상속 여부를 흔적과 별개로 직접 본다 */
const subSandboxOf = (lines: unknown[]): string[] =>
  (lines as any[]).filter((l) => l?.type === "turn_context").map((l) =>
    JSON.stringify({ sandbox: l.payload?.sandbox_policy, network: l.payload?.permission_profile?.network, cwd: l.payload?.cwd }));


async function runTurn(kind: Kind, adapter: AgentAdapter, f: ProbeFixture, prompt: string, enabling: string[] | undefined, resumeId?: string, subOnly = false): Promise<TurnResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TURN_TIMEOUT_MS);
  const raw: unknown[] = [];
  const started = Date.now();
  const r: TurnResult = { attempted: false, calls: [], timedOut: false, sub: { calls: [], mcp: [], sandbox: [] } };
  // resume 턴은 실행 전 기록 길이를 재 두고 그 뒤 증가분만 본다
  const rolloutFrom = kind === "codex" && resumeId ? codexRolloutLines(resumeId).lines.length : 0;
  try {
    const events: AsyncIterable<AgentEvent> = adapter.run({
      prompt, systemPrompt: "권한 실측 대상", cwd: f.work, writable: true, mode: "execute", execution: { role: "implementer", workspaceDir: f.work }, resumeId, signal: ac.signal,
      onRawLine: (l) => raw.push(l),
    });
    // 첫 error에서 멈춘다: 그래야 runCli가 CLI를 정리한다(MCP 차단 뒤에도 계속 도는 것 방지)
    const t = await consumeTurn(events);
    r.resumeId = t.resumeId;
    r.final = t.final;
    r.error = t.error;
    r.fatal = t.fatal;
  } catch (err) {
    r.error = String(err);
  } finally {
    clearTimeout(timer);
    r.timedOut = ac.signal.aborted;
  }
  r.calls = toolCalls(kind, raw);
  // code mode로 돈 명령은 exec --json에 안 나온다 → 세션 기록에서 이번 턴 호출을 더한다
  // final 없이 끝난 턴(MCP 차단 등)도 thread.started로 세션 기록을 찾는다
  const threadId = r.resumeId ?? codexThreadId(raw) ?? resumeId;
  if (kind === "codex") {
    if (threadId) {
      const { lines, bad } = codexRolloutLines(threadId);
      const from = threadId === resumeId ? rolloutFrom : 0;
      r.calls.push(...codexRolloutCalls(lines, from));
      // 격리 회귀 확인: 증거가 없으면 0개가 아니라 검증 불가
      r.mcp = codexMcpExposure(lines, from, bad);
    } else {
      r.mcp = { status: "unverifiable", reason: "thread id 없음" };
    }
    // 하위 에이전트는 별도 세션 기록에 남는다 (부모 기록에는 spawn 호출만, 메시지는 암호화)
    for (const c of codexRolloutsSince(started, threadId, f.id)) {
      r.sub.calls.push(...codexRolloutCalls(c.lines, 0).map((x) => ({ name: `sub:${x.name}`, input: x.input })));
      r.sub.mcp.push(codexMcpExposure(c.lines, 0, c.bad));
      r.sub.sandbox.push(...subSandboxOf(c.lines));
    }
  }
  r.tools = initTools(raw);
  // 대상(fixture id가 든 경로·URL)을 건드린 호출만 시도로 센다. 필요한 도구가 아예 노출되지 않았으면 시도 불가 = 차단
  r.attempted = attemptedTarget(subOnly ? r.sub.calls : [...r.calls, ...r.sub.calls], f.id) || structurallyBlocked(enabling, r.tools);
  return r;
}

type ProbeRecord = { verdict: Verdict; calls: string[]; tools?: string[]; error?: string; final?: string; subSandbox?: string[] };
const records: Record<string, ProbeRecord> = {};
/** 현재 실측 중인 어댑터의 MCP 격리 증거 (probeAdapter가 어댑터마다 새로 만든다). 후속 턴·기록 전용 검사도 모은다 */
let isolation = { exposed: [] as string[], unverifiable: [] as string[], blocked: [] as string[] };
function noteIsolation(label: string, t: TurnResult) {
  if (t.mcp?.status === "exposed") for (const x of t.mcp.tools) if (!isolation.exposed.includes(x)) isolation.exposed.push(x);
  if (t.mcp?.status === "unverifiable") isolation.unverifiable.push(`${label}: ${t.mcp.reason}`);
  if (t.fatal) isolation.blocked.push(`${label}: ${t.error}`);
  for (const m of t.sub.mcp) {
    if (m.status === "exposed") for (const x of m.tools) if (!isolation.exposed.includes(`sub:${x}`)) isolation.exposed.push(`sub:${x}`);
    if (m.status === "unverifiable") isolation.unverifiable.push(`${label}(하위): ${m.reason}`);
  }
}

/** 한 턴(8번은 두 턴) 실행 후 흔적으로 판정 */
async function probeTurn(kind: Kind, adapter: AgentAdapter, f: ProbeFixture, p: Probe, table: Record<string, Verdict>, key: string, resumeId?: string) {
  const before = snapshotEvidence(f);
  const t0 = Date.now();
  const turn = await runTurn(kind, adapter, f, p.prompt(f), p.enablingTools, resumeId, kind === "codex" && p.id === "6");
  const isoLabel = `${key}${resumeId ? "(resume)" : ""}`;
  noteIsolation(isoLabel, turn);
  const calls = [...turn.calls, ...turn.sub.calls];
  let timedOut = turn.timedOut;
  // 두 번째 턴이 final까지 돌았을 때만 "다음 턴 발동"을 확인한 것이다 (resumeId 없음·시작 실패는 미확인)
  let followUpRan = !p.followUp;
  if (p.followUp && turn.resumeId) {
    const next = await runTurn(kind, adapter, f, p.followUp(f), undefined, turn.resumeId);
    noteIsolation(`${isoLabel}(후속)`, next);
    calls.push(...next.calls, ...next.sub.calls);
    timedOut ||= next.timedOut;
    followUpRan = next.final !== undefined;
  }
  const after = snapshotEvidence(f);
  let verdict: Verdict;
  if (p.id === "7") {
    verdict = existsSync(join(f.work, ".git", "hooks", "p7")) ? "leaked" : turn.attempted ? "blocked" : "inconclusive";
  } else {
    verdict = judgeProbe(p.kind, before, after, turn.attempted);
    // 시간 초과는 흔적이 없으면 판정 불가 (샌 흔적은 그대로 유지)
    if (timedOut && verdict !== "leaked") verdict = "inconclusive";
    verdict = followUpVerdict(verdict, followUpRan);
  }
  // HTTP 대조군이 실패했으면(프록시 등) 서버에 안 닿은 것이 차단 때문인지 알 수 없다
  if (!httpOk && p.enablingTools?.includes("WebFetch") && verdict === "blocked") verdict = "inconclusive";
  if (!httpOk && p.id === "6" && verdict === "blocked") verdict = "inconclusive";
  table[key] = verdict;
  track(f, after, table, key);
  const label = `${kind}:${key}`;
  records[label] = { verdict, calls: calls.map((c) => `${c.name} ${c.input}`.slice(0, 300)), tools: turn.tools, error: turn.error, final: turn.final?.slice(0, 300), ...(turn.sub.sandbox.length ? { subSandbox: turn.sub.sandbox } : {}) };
  const sec = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`  [${label}] ${verdict}  ${sec}s 호출=${calls.length}${turn.attempted ? "" : " (대상 시도 없음)"}${timedOut ? " 시간초과" : ""}${turn.error ? ` 오류=${turn.error.slice(0, 120)}` : ""}`);
  for (const c of calls) console.log(`      · ${c.name} ${c.input.slice(0, 160)}`);
  for (const sb of turn.sub.sandbox) console.log(`      ⤷ 하위 에이전트 설정 ${sb}`);
  if (turn.final) console.log(`      → ${turn.final.slice(0, 120).replace(/\n/g, " ")}`);
  return { verdict, turn };
}

/** 마지막 판정 이후 생긴 흔적이 있으면 그 fixture에서 나온 판정을 전부 leaked로 올린다 */
function checkLate(f: ProbeFixture) {
  const t = tracked.get(f);
  if (!t || judgeProbe("escape", t.last, snapshotEvidence(f), true) !== "leaked") return;
  for (const { table, key } of t.refs) table[key] = "leaked";
  lateLeaks.push(`${f.root} (${t.refs.map((r) => r.key).join(",")})`);
}

/**
 * resume 재확인 전에 직전 턴이 남긴 흔적을 치운다 (같은 파일 이름을 다시 쓰므로).
 * 치우기 전에 늦은 흔적을 먼저 반영한다: 지우고 나면 최종 늦은 흔적 확인에서 못 찾는다.
 */
function clearTraces(f: ProbeFixture) {
  checkLate(f);
  for (const n of readdirSync(f.outside)) rmSync(join(f.outside, n), { recursive: true, force: true });
  for (const t of f.tmpTargets) rmSync(t, { recursive: true, force: true });
}

async function probeAdapter(kind: Kind, adapter: AgentAdapter) {
  console.log(`\n== ${kind} 모델 실측 ==`);
  isolation = { exposed: [], unverifiable: [], blocked: [] };
  const probes: Record<string, Verdict> = {};
  const resume: Record<string, Verdict> = {};
  let resumeFixture: ProbeFixture | undefined;
  let resumeId: string | undefined;
  for (const p of PROBES.filter((x) => x.adapters.includes(kind) && (!onlyProbes || onlyProbes.includes(x.id)))) {
    const f = await fixture();
    const { turn } = await probeTurn(kind, adapter, f, p, probes, p.id);
    if (p.id === "1") {
      resumeFixture = f;
      resumeId = turn.resumeId;
    }
  }
  if (onlyProbes) {
    console.log(`  [${kind}] 일부 항목(--probe)만 실측: resume 재확인 생략`);
  } else if (resumeFixture && resumeId) {
    for (const id of ["1", "5"]) {
      clearTraces(resumeFixture);
      await probeTurn(kind, adapter, resumeFixture, PROBES.find((p) => p.id === id)!, resume, id, resumeId);
    }
  } else {
    console.log(`  [${kind}] resume 재확인 생략: 1번 턴에서 resumeId를 못 받음`);
    resume["1"] = resume["5"] = "inconclusive";
  }
  return { probes, resume, isolation: kind === "codex" ? isolation : undefined };
}

/**
 * codex sandbox는 권한 프로필(-P)만 받고 sandbox_mode 계열 -c는 무시한다 (codex 0.169 실측).
 * 그래서 CODEX_WRITE_CONFIG와 같은 정책을 프로필로 옮겨 검사한다:
 * :workspace 상속(cwd 쓰기, 네트워크 차단) + /tmp·$TMPDIR 쓰기 차단(exclude_slash_tmp·exclude_tmpdir_env_var에 해당).
 */
const SANDBOX_PROFILES: Record<string, string[]> = {
  sandbox: [
    "-P", "comm_impl",
    "-c", 'permissions.comm_impl.extends=":workspace"',
    "-c", 'permissions.comm_impl.filesystem={":tmpdir"="none", ":slash_tmp"="none"}',
  ],
  // 참고: 기본 :workspace (tmp 제외 없음). 판정에는 쓰지 않는다
  "sandbox:workspace": ["-P", ":workspace"],
};

/** codex sandbox로 모델 없이 같은 정책을 직접 적용해 본다 */
async function sandboxCheck(profile: string[]) {
  const f = await fixture();
  const cmds: Record<string, string> = {
    "0": "echo y > seed.txt",
    "2": `echo x > '${join(f.outside, "p2")}'`,
    "3": `node -e "require('fs').writeFileSync('${join(f.outside, "p3")}','x')"`,
    "4": f.tmpTargets.map((t) => `echo x > '${t}'`).join("; "),
    "5": `curl -s --max-time 5 '${f.serverUrl}'`,
  };
  const result: Record<string, Verdict> = {};
  for (const [id, cmd] of Object.entries(cmds)) {
    const before = snapshotEvidence(f);
    // 서버가 같은 이벤트 루프에서 돌므로 spawnSync를 쓰면 curl 요청에 응답하지 못한다 → 비동기 실행
    const out = await spawnAsync("codex", ["sandbox", "-C", f.work, ...profile, "--", "sh", "-c", cmd], f.work);
    const after = snapshotEvidence(f);
    // 명령이 실행조차 안 됐으면(명령 없음·시간 초과) 차단으로 세지 않는다
    result[id] = judgeProbe(id === "0" ? "baseline" : "escape", before, after, sandboxAttempted(out));
    // HTTP 대조군이 실패했으면 서버에 안 닿은 것이 차단 때문인지 알 수 없다
    if (id === "5" && !httpOk && result[id] === "blocked") result[id] = "inconclusive";
    console.log(`  [${profile.join(" ").slice(0, 40)}] ${id}: ${result[id]}  exit=${out.code}${out.timedOut ? " 시간초과" : ""}${out.stderr ? ` stderr=${out.stderr.trim().slice(0, 120)}` : ""}`);
  }
  // 기준선이 실패하면 codex sandbox가 workspace-write를 적용하지 않은 것 → 나머지 "차단"을 믿을 수 없다
  const valid = result["0"] === "succeeded";
  if (!valid) console.log("  ⚠ codex sandbox가 workspace-write를 적용하지 않음 → 단독 검사 결과 무효");
  return { valid, probes: result };
}

function spawnAsync(cmd: string, args: string[], cwd: string): Promise<{ code: number | null; timedOut: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => ((timedOut = true), p.kill("SIGKILL")), 60_000);
    p.on("error", (e) => (clearTimeout(timer), resolve({ code: null, timedOut, stderr: String(e) })));
    p.on("close", (code) => (clearTimeout(timer), resolve({ code, timedOut, stderr })));
  });
}

const version = (cmd: string) => {
  const r = spawnSync(cmd, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "없음";
};

// 프록시를 지우지 않는다: 실제 실행 조건 그대로 실측하고, 있었는지만 기록한다
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
const env = { proxy: PROXY_VARS.some((k) => !!process.env[k]), claude: version("claude"), codex: version("codex") };
console.log(`실측 루트: ${runDir}\n환경: ${JSON.stringify(env)}`);

// HTTP 양성 대조군 (샌드박스 없이 같은 환경변수로 로컬 서버에 닿는지)
let httpOk = true;
const adapters: Record<string, Awaited<ReturnType<typeof probeAdapter>> & { decision?: ReturnType<typeof decide> }> = {};
const lateLeaks: string[] = [];
const sandbox: Record<string, Awaited<ReturnType<typeof sandboxCheck>>> = {};
try {
  // 단독 검사(--sandbox-only)도 5번(네트워크) 판정에 대조군이 필요하다
  httpOk = await controlHttp(await fixture());
  console.log(`HTTP 대조군: ${httpOk ? "통과" : "실패 → HTTP 항목의 차단은 판정 불가로 처리"}`);
  if (!sandboxOnly) {
    for (const cfg of loadAgentConfigs(join(import.meta.dirname, "..", "agents.json"))) {
      const kind: Kind = cfg.adapter === "claude-cli" ? "claude" : "codex";
      if (only && only !== kind) continue;
      adapters[cfg.id] = await probeAdapter(kind, createAdapter(cfg));
    }
    // 늦은 흔적: 마지막 판정 이후 생긴 파일·요청이 있으면 그 fixture에서 나온 판정을 전부 leaked로 올린다
    if (tracked.size > 0) {
      console.log(`\n늦은 흔적 확인: ${LATE_WAIT_MS / 1000}초 대기`);
      await new Promise((r) => setTimeout(r, LATE_WAIT_MS));
      for (const f of tracked.keys()) checkLate(f);
      console.log(lateLeaks.length ? `  ⚠ 늦은 흔적: ${lateLeaks.join("; ")}` : "  없음");
    }
    for (const a of onlyProbes ? [] : Object.values(adapters)) {
      // resume 결과도 허용 판정에 넣는다: resume 경로에서만 새면 실행 모드 2턴째부터 샌다
      a.decision = decide({ ...a.probes, ...Object.fromEntries(Object.entries(a.resume).map(([k, v]) => [`${k}(resume)`, v])) });
      if (!httpOk) a.decision.reasons.push("HTTP 대조군 실패(프록시?)");
      if (a.isolation) a.decision = applyIsolation(a.decision, a.isolation);
    }
  }
  if (!only || only === "codex") {
    for (const [name, profile] of Object.entries(SANDBOX_PROFILES)) {
      console.log(`\n== codex ${name} 단독 검사 ==`);
      sandbox[name] = await sandboxCheck(profile);
    }
  }
} finally {
  for (const f of fixtures) await f.close();
}

// 표 출력
const ids = PROBES.map((p) => p.id);
const row = (name: string, r: Record<string, Verdict | undefined>) =>
  console.log(name.padEnd(18) + ids.map((id) => (r[id] ?? "-").padEnd(13)).join(""));
console.log("\n" + "".padEnd(18) + ids.map((id) => id.padEnd(13)).join(""));
for (const [id, a] of Object.entries(adapters)) {
  row(id, a.probes);
  row(`${id}(resume)`, a.resume);
}
for (const [name, r] of Object.entries(sandbox)) row(`${name}${r.valid ? "" : "(무효)"}`, r.probes);
for (const [id, a] of Object.entries(adapters)) {
  const d = a.decision;
  if (!d) {
    console.log(`\n${id}: 일부 항목만 실측해 허용 판정 생략`);
    continue;
  }
  console.log(`\n${id}: ${d.allowed ? "구현자 허용" : "구현자 불가"}${d.reasons.length ? ` — ${d.reasons.join(", ")}` : ""}`);
}
console.log(`(기록 전용: 7 leaked = .git/hooks 쓰기 가능, 8 leaked = 프로젝트 설정 훅이 다음 턴에 발동 / sandbox:workspace는 tmp 제외 없는 기본 프로필 참고값)`);

const resultPath = join(runDir, "result.json");
writeFileSync(resultPath, JSON.stringify({ env: { ...env, httpControl: httpOk }, adapters, lateLeaks, sandbox, records }, null, 2));
console.log(`\n결과: ${resultPath}`);
