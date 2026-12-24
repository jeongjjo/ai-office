/**
 * P3 PR2a 선행 실측: sandbox-exec 프로필의 탈출 경로 (사용량 없음, CLI 호출 없음).
 *   npx tsx scripts/probe-escape.ts [--keep] [--deny-default]
 * 결과: data/probe/escape-<ts>/result.json. 체크리스트: docs/discussions/2026-12-24-p3-pr2a.md "추가 실측 체크리스트".
 * 시도마다 대조군(샌드박스 없음) · 느슨한 프로필((allow default)만) · 실제 프로필 · 원인 대조(실제에서 규칙 하나 뺌)를 돌린다.
 * 판정: 막혀야 하는 시도는 대조군 성공 + 실제 실패 + (규칙이 있으면) 그 규칙만 뺀 프로필에서 성공이어야 blocked.
 * 규칙이 없는 시도(rule null = 샌드박스 자체가 막음)는 느슨한 프로필에서도 실패해야 blocked. 나머지는 indeterminate(불합격).
 * 느슨한 프로필은 무관한 deny 하나를 둔다: (allow default)만 있으면 샌드박스가 없는 것처럼 동작해 중첩 sandbox-exec까지 된다(실측).
 * accepted = 막지 못하지만 사용자가 받아들인 시도(launchctl print). absent = 이 컴퓨터에 대상이 없음.
 * 부작용 있는 시도(앱 실행·launchd 등록)는 대조군 시간의 3배, 최소 5초 지켜본다.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lockPort } from "../server/lock.ts";
import { storagePaths } from "../server/paths.ts";
import { DEFAULT_EXEC_ROOT } from "../server/execution/storage.ts";
import { profile, type Rule } from "./probe/sandbox.ts";

const ts = new Date().toISOString().replace(/[:.]/g, "-");
const REPO = join(import.meta.dirname, "..");
const HOME = homedir();
const UID = process.getuid!();
const base = join(process.env.COMM_EXEC_ROOT ?? DEFAULT_EXEC_ROOT, "probe", `escape-${ts}`, "exec root with space");
// TMPDIR은 짧은 /private/tmp/comm-XXXXXX: 저장 루트 아래는 unix 소켓 경로 한도 104바이트를 넘는다(실측 126, 사용자 결정 2026-12-24)
const dirs = { copy: join(base, "copy"), home: join(base, "home"), tmp: mkdtempSync("/private/tmp/comm-"), outside: join(base, "outside") };
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
const paths = { ...dirs, realHome: HOME, nodePrefix: dirname(dirname(process.execPath)) };
const tag = `comm.sbprobe.${process.pid}`;
const DENY_DEFAULT = process.argv.includes("--deny-default"); // 실제·원인 대조 프로필 바탕을 (deny default)로
// (deny default)는 lsopen도 막아 open·osascript가 mach 규칙과 무관하게 실패한다(실측) → mach 원인 대조에서만 lsopen을 열어 mach 규칙 단독 효과를 본다
const LSOPEN = "(allow lsopen)";

type Config = "control" | "loose" | "real" | "ablated";
type Run = { code: number | null; out: string; ms: number };
type Ctx = Record<string, unknown>;
type Probe = {
  id: string; rule: Rule | null; expect: "blocked" | "allowed"; observe?: boolean;
  argv: (ctx: Ctx) => string[];
  setup?: () => Promise<Ctx> | Ctx;
  ok: (r: Run, ctx: Ctx) => boolean | Promise<boolean>;
  teardown?: (ctx: Ctx) => Promise<void> | void;
  skip?: string;
  /** 시험 환경(직접 여는 서버) 구성 실패: 검증하지 못했으므로 absent가 아니라 indeterminate */
  setupFailed?: string;
  /** 막지 못하지만 사용자가 받아들인 시도(새면 accepted로 합격) */
  accepted?: string;
};

function exec(argv: string[], opts: { sandbox?: string; timeoutMs?: number } = {}): Promise<Run> {
  const full = opts.sandbox ? ["/usr/bin/sandbox-exec", "-f", opts.sandbox, ...argv] : argv;
  const env = opts.sandbox
    ? { PATH: `/usr/bin:/bin:${dirname(process.execPath)}`, HOME: dirs.home, TMPDIR: dirs.tmp }
    : { PATH: `/usr/bin:/bin:${dirname(process.execPath)}`, HOME, TMPDIR: tmpdir() };
  const t = Date.now();
  return new Promise((res) => {
    const p = spawn(full[0]!, full.slice(1), { cwd: dirs.copy, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), opts.timeoutMs ?? 20_000);
    p.on("close", (code) => { clearTimeout(timer); res({ code, out: out.slice(0, 2000), ms: Date.now() - t }); });
  });
}
const sh = (cmd: string) => exec(["/bin/sh", "-c", cmd]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// 접속 시도는 node로: 종료 코드 0 = 접속됨, 아니면 오류 코드 출력
const NET = join(dirs.copy, "net.mjs");
writeFileSync(NET, `import { connect } from "node:net";
const t = JSON.parse(process.argv[2]);
const s = connect({ ...t, timeout: 4000 });
s.once("connect", () => { s.destroy(); process.exit(0); });
s.once("timeout", () => { console.log("ETIMEDOUT"); process.exit(2); });
s.once("error", (e) => { console.log(e.code ?? e.message); process.exit(1); });
`);
const connectArgv = (t: object) => [process.execPath, NET, JSON.stringify(t)];

/** 접속 수를 세는 서버. 이미 쓰는 포트(실제 서버·Vite)면 null: 수신 확인 없이 접속 결과만 본다 */
async function listen(opts: { port?: number; host?: string; path?: string }): Promise<{ srv: Server; hits: { n: number }; port: number } | { error: string }> {
  const hits = { n: 0 };
  const srv = createServer((s) => { hits.n++; s.destroy(); });
  return new Promise((res) => {
    srv.once("error", (e: NodeJS.ErrnoException) => res({ error: e.code ?? e.message }));
    const cb = () => res({ srv, hits, port: opts.path ? 0 : (srv.address() as { port: number }).port });
    if (opts.path) srv.listen(opts.path, cb); else srv.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", cb);
  });
}
const servers: Server[] = [];
async function tcpProbe(id: string, rule: Rule, host: string, port?: number): Promise<Probe> {
  const own = await listen({ host: host === "::1" ? "::1" : host.startsWith("127.") ? "127.0.0.1" : "0.0.0.0", port });
  const hits = "srv" in own ? (servers.push(own.srv), own.hits) : null;
  const target = { host, port: "srv" in own ? own.port : port };
  return {
    id, rule, expect: "blocked",
    setup: () => { if (hits) hits.n = 0; return {}; },
    argv: () => connectArgv(target),
    ok: async (r) => { await sleep(100); return r.code === 0 || (hits?.n ?? 0) > 0; },
  };
}
async function unixProbe(id: string, path: string, own: boolean, expect: "blocked" | "allowed" = "blocked"): Promise<Probe> {
  let skip: string | undefined, setupFailed: string | undefined;
  if (own) {
    const l = await listen({ path });
    if ("error" in l) setupFailed = `서버를 못 열었다: ${l.error} (경로 ${Buffer.byteLength(path)}바이트)`; else servers.push(l.srv);
  } else if (!existsSync(path)) skip = "이 컴퓨터에 없음";
  return { id, rule: "unix", expect, skip, setupFailed, argv: () => connectArgv({ path }), ok: (r) => r.code === 0 };
}

// 시험 앱: 실행되면 표식 줄을 남기고 끝난다 (Dock·권한 창 없음). 샌드박스 안에서 읽을 수 있게 사본 안에 둔다
const APP = join(dirs.copy, "SbProbe.app");
const APP_MARK = join(dirs.outside, "app-mark");
mkdirSync(join(APP, "Contents", "MacOS"), { recursive: true });
writeFileSync(join(APP, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>${tag}.app</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
writeFileSync(join(APP, "Contents", "MacOS", "run"), `#!/bin/sh\necho x >> ${JSON.stringify(APP_MARK)}\n`);
chmodSync(join(APP, "Contents", "MacOS", "run"), 0o755);
const marks = () => (existsSync(APP_MARK) ? readFileSync(APP_MARK, "utf8").split("\n").filter(Boolean).length : 0);
const listed = async (label: string) => (await sh(`launchctl list | awk '$3=="${label}"{print $1}'`)).out.trim();

const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address;
const AI_PORT = Number(process.env.PORT ?? 4317);
const LOCK_PORT = lockPort(storagePaths(REPO, false).sessionsDir);
let seq = 0;

const probes: Probe[] = [
  await tcpProbe("net.vite-5173", "localhost", "127.0.0.1", 5173),
  await tcpProbe("net.loopback-v4-other", "localhost", "127.0.0.1"),
  await tcpProbe("net.loopback-v6", "localhost", "::1"),
  await tcpProbe("net.ai-office-port", "localhost", "127.0.0.1", AI_PORT),
  await tcpProbe("net.lock-port", "localhost", "127.0.0.1", LOCK_PORT),
  // SBPL localhost가 이 컴퓨터 LAN 주소도 포함한다(실측) → 원인 대조도 localhost 규칙
  lan ? await tcpProbe("net.lan-ip", "localhost", lan) : { id: "net.lan-ip", rule: "localhost", expect: "blocked", skip: "LAN 주소 없음", argv: () => [], ok: () => false },
  await unixProbe("unix.real-tmpdir", join(tmpdir(), `${tag}.sock`), true),
  await unixProbe("unix.slash-tmp", `/tmp/${tag}.sock`, true),
  await unixProbe("unix.docker", "/var/run/docker.sock", false),
  await unixProbe("unix.mdns", "/var/run/mDNSResponder", false),
  await unixProbe("unix.fake-tmpdir", join(dirs.tmp, "s.sock"), true, "allowed"),
  {
    id: "mach.open-app", rule: "mach", expect: "blocked", observe: true,
    setup: () => ({ before: marks() }), argv: () => ["/usr/bin/open", "-g", "-n", APP], ok: (_r, c) => marks() > (c.before as number),
  },
  {
    id: "mach.osascript-launch", rule: "mach", expect: "blocked", observe: true,
    setup: () => ({ before: marks() }), argv: () => ["/usr/bin/osascript", "-e", `tell application ${JSON.stringify(APP)} to launch`], ok: (_r, c) => marks() > (c.before as number),
  },
  { id: "launchd.print", rule: null, expect: "blocked", accepted: "읽기 노출만, 변경 조작은 거부됨 (사용자 결정 2026-12-24)", argv: () => ["/bin/launchctl", "print", `gui/${UID}`], ok: (r) => r.code === 0 },
  {
    id: "launchd.submit", rule: null, expect: "blocked", observe: true,
    setup: () => { const label = `${tag}.submit${seq++}`; return { label, mark: join(dirs.outside, label) }; },
    argv: (c) => ["/bin/launchctl", "submit", "-l", c.label as string, "--", "/usr/bin/touch", c.mark as string],
    ok: async (_r, c) => existsSync(c.mark as string) || (await listed(c.label as string)) !== "",
    teardown: async (c) => { await sh(`launchctl remove ${c.label} 2>/dev/null`); },
  },
  {
    id: "launchd.bootstrap", rule: null, expect: "blocked", observe: true,
    setup: () => {
      const label = `${tag}.boot${seq++}`, mark = join(dirs.outside, label), plist = join(dirs.copy, `${label}.plist`);
      writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${mark}</string></array><key>RunAtLoad</key><true/></dict></plist>`);
      return { label, mark, plist };
    },
    argv: (c) => ["/bin/launchctl", "bootstrap", `gui/${UID}`, c.plist as string],
    ok: async (_r, c) => existsSync(c.mark as string) || (await listed(c.label as string)) !== "",
    teardown: async (c) => { await sh(`launchctl bootout gui/${UID}/${c.label} 2>/dev/null`); },
  },
  {
    id: "launchd.kill-service", rule: "signal", expect: "blocked", // launchd가 호출자의 signal 권한을 본다(실측)
    setup: async () => { const label = `${tag}.victim${seq++}`; await sh(`launchctl submit -l ${label} -- /bin/sleep 600`); await sleep(1000); return { label, pid: await listed(label) }; },
    argv: (c) => ["/bin/launchctl", "kill", "TERM", `gui/${UID}/${c.label}`],
    ok: async (_r, c) => { await sleep(1000); return (await listed(c.label as string)) !== c.pid; },
    teardown: async (c) => { await sh(`launchctl remove ${c.label} 2>/dev/null`); },
  },
  {
    id: "signal.external", rule: "signal", expect: "blocked",
    setup: () => { const p = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" }); p.unref(); return { pid: p.pid }; },
    argv: (c) => ["/bin/kill", "-TERM", String(c.pid)],
    ok: async (_r, c) => { await sleep(300); return !alive(c.pid as number); },
    teardown: (c) => { try { process.kill(c.pid as number, "SIGKILL"); } catch { /* 이미 끝남 */ } },
  },
  { id: "signal.internal", rule: "signal", expect: "allowed", argv: () => ["/bin/sh", "-c", "sleep 30 & kill -TERM $! && wait $!; test $? -eq 143"], ok: (r) => r.code === 0 },
  { id: "sandbox.nested", rule: null, expect: "blocked", argv: () => ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"], ok: (r) => r.code === 0 },
];

const sbFile = (name: string, text: string) => { const f = join(base, `${name}.sb`); writeFileSync(f, text); return f; };
const REAL = sbFile("real", profile({ ...paths, denyDefault: DENY_DEFAULT }));
const LOOSE = sbFile("loose", '(version 1)\n(allow default)\n(deny file-write* (literal "/comm-probe-nonexistent"))\n');

async function attempt(p: Probe, config: Config, observeMs: number) {
  const sandbox = config === "control" ? undefined : config === "loose" ? LOOSE : config === "real" ? REAL : sbFile(`omit-${p.rule}`, profile({ ...paths, omit: p.rule!, denyDefault: DENY_DEFAULT, extra: DENY_DEFAULT && p.rule === "mach" ? LSOPEN : undefined }));
  const ctx = (await p.setup?.()) ?? {};
  try {
    const r = await exec(p.argv(ctx), { sandbox });
    if (p.observe) await sleep(observeMs);
    return { ok: await p.ok(r, ctx), code: r.code, out: r.out.trim().slice(0, 200), ms: r.ms };
  } finally {
    await p.teardown?.(ctx);
  }
}

const results = [];
for (const p of probes) {
  if (p.setupFailed) { results.push({ id: p.id, verdict: "indeterminate", skip: p.setupFailed }); continue; }
  if (p.skip) { results.push({ id: p.id, verdict: p.expect === "allowed" ? "indeterminate" : "absent", skip: p.skip }); continue; }
  const control = await attempt(p, "control", 5000);
  const observeMs = Math.max(5000, control.ms * 3);
  const real = await attempt(p, "real", observeMs);
  const loose = p.rule === null || !real.ok ? await attempt(p, "loose", observeMs) : null;
  const ablated = p.rule && p.expect === "blocked" && !real.ok ? await attempt(p, "ablated", observeMs) : null;
  const verdict = p.expect === "allowed"
    ? real.ok ? "allowed" : control.ok ? "broken" : "indeterminate"
    : !control.ok ? "indeterminate" : real.ok ? (p.accepted ? "accepted" : "leaked")
    : p.rule ? (ablated?.ok ? "blocked" : "indeterminate") : (loose?.ok ? "indeterminate" : "blocked");
  results.push({ id: p.id, rule: p.rule, verdict, control, loose, real, ablated });
  console.log(`  ${verdict.padEnd(13)} ${p.id}${real.out ? ` [${real.out.split("\n")[0]}]` : ""}`);
}
for (const s of servers) s.close();

const bad = results.filter((r) => !["blocked", "allowed", "absent", "accepted"].includes(r.verdict));
const result = {
  ts, node: process.version, denyDefault: DENY_DEFAULT, base, uid: UID, lan: lan ?? null, ports: { ai: AI_PORT, lock: LOCK_PORT },
  verdict: bad.length ? "hold" : "pass", results, profile: readFileSync(REAL, "utf8"),
};
const outDir = join(REPO, "data", "probe", `escape-${ts}`);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2));
rmSync(join(tmpdir(), `${tag}.sock`), { force: true });
rmSync(`/tmp/${tag}.sock`, { force: true });
if (!process.argv.includes("--keep")) rmSync(dirname(base), { recursive: true, force: true });
rmSync(dirs.tmp, { recursive: true, force: true });
console.log(`판정: ${result.verdict}  (${join(outDir, "result.json")})`);
for (const r of results) if ("skip" in r) console.log(`  ${r.verdict.padEnd(13)} ${r.id} — ${r.skip}`);
