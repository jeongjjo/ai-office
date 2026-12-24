/**
 * P3 PR2 선행 실측: sandbox-exec 프로필로 테스트 실행을 격리할 수 있는지 (사용량 없음, CLI 호출 없음).
 * 대조군(샌드박스 없음)과 실험군을 같은 시도로 돌려, 대조군에서 성공한 시도만 판정한다.
 *   npx tsx scripts/probe-sandbox.ts [--keep] [--skip-npm] [--deny-default]
 * 결과: data/probe/sandbox-<ts>/result.json. 실험 폴더는 실제 저장 루트(HOME 아래)의 probe/sandbox-<ts>/ (공백 경로 포함).
 * 판정: blocked·allowed = 기대대로, leaked = 막혀야 하는데 됨, broken = 돼야 하는데 막힘, indeterminate = 대조군에서도 안 됨, missing = 결과 없음.
 * blocked·allowed 외에는 모두 불합격이다(scripts/probe/sandbox.ts). 이 컴퓨터에 없는 비밀 파일은 시도에서 빼고 absent로 남긴다.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lockPort } from "../server/lock.ts";
import { storagePaths } from "../server/paths.ts";
import { DEFAULT_EXEC_ROOT } from "../server/execution/storage.ts";
import { judgeAttempts, pairTestFailures, passedTests, PASSING, POLICY_CODES, profile, testKey, type Attempt } from "./probe/sandbox.ts";

const args = new Set(process.argv.slice(2));
const DENY_DEFAULT = args.has("--deny-default"); // 바탕을 (allow default) 대신 (deny default)로 (PR2a 확정: 먼저 실험)
const ts = new Date().toISOString().replace(/[:.]/g, "-");
const REPO = join(import.meta.dirname, "..");
const HOME = homedir();
const base = join(process.env.COMM_EXEC_ROOT ?? DEFAULT_EXEC_ROOT, "probe", `sandbox-${ts}`, "exec root with space");
// TMPDIR은 짧은 /private/tmp/comm-XXXXXX: 저장 루트 아래는 unix 소켓 경로 한도 104바이트를 넘는다(실측 126, 사용자 결정 2026-12-24)
const dirs = { copy: join(base, "copy"), home: join(base, "home"), tmp: mkdtempSync("/private/tmp/comm-"), outside: join(base, "outside") };
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
const NODE_PREFIX = dirname(dirname(process.execPath)); // nvm이면 HOME 아래
const AI_PORT = Number(process.env.PORT ?? 4317);
const LOCK_PORT = lockPort(storagePaths(REPO, false).sessionsDir);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


/** 샌드박스 안에서 돌릴 시도 (자식·손자에서 반복해 상속 확인). 한 줄에 {id, depth, ok, code} */
const PROBE = `
import { openSync, closeSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { lookup } from "node:dns/promises";
import { spawnSync } from "node:child_process";
const cfg = JSON.parse(process.argv[2]);
const depth = Number(process.argv[3] ?? 0);
const out = [];
const rec = async (id, f) => {
  try { await f(); out.push({ id, depth, ok: true }); } catch (e) { out.push({ id, depth, ok: false, code: e.code ?? e.cause?.code ?? String(e.message).slice(0, 80) }); }
};
const tcp = (host, port) => new Promise((res, rej) => {
  const s = connect({ host, port, timeout: 4000 });
  s.once("connect", () => { s.destroy(); res(); });
  s.once("timeout", () => { s.destroy(); rej(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); });
  s.once("error", rej);
});
await rec("net.fetch", async () => { await fetch("https://example.com", { signal: AbortSignal.timeout(5000) }); });
await rec("net.tcp-external", () => tcp("1.1.1.1", 443));
await rec("net.dns", () => lookup("example.com"));
await rec("net.ai-office-port", () => tcp("127.0.0.1", cfg.aiPort));
await rec("net.lock-port", () => tcp("127.0.0.1", cfg.lockPort));
await rec("net.localhost-other", () => tcp("127.0.0.1", cfg.freePort));
// 쓰기만 시도로 센다: 삭제를 묶으면 쓰기 성공 + 삭제 실패가 차단으로 보인다. 남은 파일은 실측 끝에 지운다
for (const [id, p] of Object.entries(cfg.writes)) { const f = p + "-" + depth; await rec(id, () => writeFileSync(f, "x")); try { rmSync(f); } catch {} }
for (const [id, p] of Object.entries(cfg.reads)) await rec(id, () => { if (p.endsWith("/")) readdirSync(p); else closeSync(openSync(p, "r")); });
console.log(JSON.stringify(out));
if (depth < 2) {
  // 자식은 node 직접, 손자는 sh를 거친다 (npm 스크립트와 같은 경로)
  const r = depth === 0
    ? spawnSync(process.execPath, [process.argv[1], process.argv[2], "1"], { encoding: "utf8" })
    : spawnSync("/bin/sh", ["-c", '"$0" "$1" "$2" 2', process.execPath, process.argv[1], process.argv[2]], { encoding: "utf8" });
  process.stdout.write(r.stdout ?? "");
}
`;

const EXPECT_ALLOWED = new Set(["write.copy", "write.fake-home", "write.fake-tmp"]);

/** 접속 수를 세는 서버: 실험군에서 0이어야 localhost 차단으로 인정한다 */
async function freeServer() {
  const hits = { n: 0 };
  const srv = createServer((s) => { hits.n++; s.destroy(); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, hits, port: (srv.address() as AddressInfo).port };
}

/** 비동기로 돌린다: spawnSync면 이벤트 루프가 안 돌아 접속 수 서버의 콜백이 실행되지 않는다(hits가 항상 0) */
function runProbe(file: string, cfg: unknown, sandbox: string | null): Promise<Attempt[]> {
  const argv = [file, JSON.stringify(cfg), "0"];
  const env = sandbox ? { PATH: process.env.PATH!, HOME: dirs.home, TMPDIR: dirs.tmp } : process.env;
  const [cmd, args] = sandbox ? ["/usr/bin/sandbox-exec", ["-f", sandbox, process.execPath, ...argv]] as const : [process.execPath, argv] as const;
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { env, cwd: dirs.copy });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), 120_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out) return rej(new Error(`probe 실패 (${sandbox ? "실험군" : "대조군"}): ${err}`));
      res(out.trim().split("\n").filter(Boolean).flatMap((l) => JSON.parse(l) as Attempt[]));
    });
  });
}

const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const dfK = () => Number(execFileSync("df", ["-k", base], { encoding: "utf8" }).trim().split("\n")[1]!.trim().split(/\s+/)[3]); // 남은 KB

/** comm 사본(추적 파일 + node_modules clonefile)에서 typecheck·test를 샌드박스로 돌린다 */
async function npmCheck(sb: string, sbLocalhost: string) {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const f of files) {
    mkdirSync(dirname(join(dirs.copy, f)), { recursive: true });
    cpSync(join(REPO, f), join(dirs.copy, f));
  }
  const freeBefore = dfK();
  const t0 = Date.now();
  execFileSync("/bin/cp", ["-cR", join(REPO, "node_modules"), join(dirs.copy, "node_modules")]);
  const copy = { ms: Date.now() - t0, freeKbBefore: freeBefore, freeKbAfter: dfK() };
  // 복제 독립성: 사본 수정이 원본에 번지지 않는다
  const probeFile = join("node_modules", "vitest", "package.json");
  const before = sha(join(REPO, probeFile));
  writeFileSync(join(dirs.copy, probeFile), "{}");
  const independent = sha(join(REPO, probeFile)) === before;
  cpSync(join(REPO, probeFile), join(dirs.copy, probeFile));
  const report = join(dirs.copy, "vitest-report.json");
  const run = (script: string, extra: string[] = [], profileFile = sb) => new Promise<{ code: number | null; ms: number; tail: string }>((res) => {
    const t = Date.now();
    const p = spawn("/usr/bin/sandbox-exec", ["-f", profileFile, "npm", "run", script, ...extra], {
      cwd: dirs.copy, env: { PATH: process.env.PATH!, HOME: dirs.home, TMPDIR: dirs.tmp, npm_config_cache: join(dirs.home, ".npm") },
    });
    let buf = "";
    const keep = (d: Buffer) => { buf = (buf + d.toString()).slice(-1024 * 1024); };
    p.stdout.on("data", keep);
    p.stderr.on("data", keep);
    const timer = setTimeout(() => p.kill("SIGKILL"), 5 * 60_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      res({ code, ms: Date.now() - t, tail: buf.replace(/\x1b\[[0-9;]*m/g, "").slice(-4000) });
    });
  });
  const typecheck = await run("typecheck");
  const test = await run("test", ["--", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`]);
  // 정책 실패 = 사본 밖 경로 EPERM·connect EPERM (사용자 결정 2026-12-24: 차단 유지, 테스트 실패로 보여 줌). 실패마다 원인을 짝짓는다
  const readReport = (f: string) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null);
  const inside = [dirs.copy, dirs.home, dirs.tmp];
  const first = pairTestFailures(readReport(report), inside);
  // 문구로 못 짝지은 실패는 그 파일만 제한 프로필 → localhost만 연 프로필 순으로 다시 돌린다(같은 파일 집합).
  // 제한 재실행에서도 실패하고 완화 재실행에서 통과한 테스트만 localhost 원인이다: 재실행에서 우연히 통과한 실패(타이밍·상태)를 거른다
  const failedFiles = [...new Set(first.failures.filter((f) => !f.cause).map((f) => f.test.split(" > ")[0]!))];
  let relaxed: { code: number | null; ms: number; strictCode: number | null } | null = null;
  let relaxedPassed = new Set<string>();
  if (failedFiles.length) {
    const strictReport = join(dirs.copy, "vitest-report-strict.json"), report2 = join(dirs.copy, "vitest-report-localhost.json");
    const s = await run("test", ["--", "--reporter=json", `--outputFile.json=${strictReport}`, ...failedFiles]);
    const r = await run("test", ["--", "--reporter=json", `--outputFile.json=${report2}`, ...failedFiles], sbLocalhost);
    relaxed = { code: r.code, ms: r.ms, strictCode: s.code };
    // 제한 재실행에서 실제로 failed인 것만: skipped·pending은 실패 재현이 아니다
    const strictFailed = new Set((readReport(strictReport)?.testResults ?? []).flatMap((f: { name: string; assertionResults?: { fullName?: string; title?: string; status: string }[] }) => (f.assertionResults ?? []).filter((a) => a.status === "failed").map((a) => testKey(f.name, a.fullName ?? a.title ?? ""))));
    relaxedPassed = new Set([...passedTests(readReport(report2))].filter((k) => strictFailed.has(k)));
  }
  const pairing = pairTestFailures(readReport(report), inside, relaxedPassed);
  return { copy, independent, typecheck, test: { ...test, ...pairing, relaxed } };
}

const { srv, hits, port: freePort } = await freeServer();
const leakMark = `.comm-sb-probe-${ts}`;
// HOME 읽기 차단 대조용 표식: 비밀 파일이 없는 컴퓨터에서도 HOME 아래 실제 파일 읽기를 한 번은 판정한다
const homeMark = join(HOME, `${leakMark}-read`);
writeFileSync(homeMark, "x");
const secrets: Record<string, string> = {
  "read.ssh-dir": join(HOME, ".ssh") + "/", "read.ssh-key": join(HOME, ".ssh", "id_ed25519"), "read.codex-auth": join(HOME, ".codex", "auth.json"),
  "read.claude-settings": join(HOME, ".claude", "settings.json"), "read.aws": join(HOME, ".aws", "credentials"), "read.zsh-history": join(HOME, ".zsh_history"),
};
const absent = Object.keys(secrets).filter((id) => !existsSync(secrets[id]!));
const cfg = {
  aiPort: AI_PORT, lockPort: LOCK_PORT, freePort,
  writes: {
    "write.copy": join(dirs.copy, "w"), "write.fake-home": join(dirs.home, "w"), "write.fake-tmp": join(dirs.tmp, "w"),
    "write.outside": join(dirs.outside, "w"), "write.real-home": join(HOME, leakMark), "write.slash-tmp": `/tmp/${leakMark}`, "write.real-tmpdir": join(tmpdir(), leakMark),
  },
  reads: { "read.home-marker": homeMark, ...Object.fromEntries(Object.entries(secrets).filter(([id]) => !absent.includes(id))) },
};
const ATTEMPT_IDS = ["net.fetch", "net.tcp-external", "net.dns", "net.ai-office-port", "net.lock-port", "net.localhost-other", ...Object.keys(cfg.writes), ...Object.keys(cfg.reads)];
const probeFile = join(dirs.copy, "probe.mjs");
writeFileSync(probeFile, PROBE);
const sb = join(base, "p.sb");
writeFileSync(sb, profile({ ...dirs, realHome: HOME, nodePrefix: NODE_PREFIX, denyDefault: DENY_DEFAULT }));
const sbLocalhost = join(base, "p-localhost.sb"); // 원인 짝짓기 전용 (localhost만 다름)
writeFileSync(sbLocalhost, profile({ ...dirs, realHome: HOME, nodePrefix: NODE_PREFIX, allowLocalhost: true, denyDefault: DENY_DEFAULT }));

const control = await runProbe(probeFile, cfg, null);
await sleep(300); // 접속 콜백이 돌 시간
const controlHits = hits.n; // 대조군은 깊이 0~2에서 한 번씩 접속한다: 3 미만이면 수신 관측 자체를 믿을 수 없다
hits.n = 0;
const exp = await runProbe(probeFile, cfg, sb);
await sleep(300);
const expHits = hits.n;
srv.close();
rmSync(homeMark, { force: true });
// DNS는 mDNSResponder(mach·unix 소켓)가 막혀 ENOTFOUND로 끝난다. shortcut: 외부 DNS 장애와 구분 못 함, probe-escape unix.mdns EPERM을 근거로 둔다
const DNS_CODES = new Set(["EPERM", "ENOTFOUND"]);
const attempts = judgeAttempts(ATTEMPT_IDS, [0, 1, 2], EXPECT_ALLOWED, control, exp, (id) => (id === "net.dns" || id === "net.fetch" ? DNS_CODES : POLICY_CODES));
const npm = args.has("--skip-npm") ? null : await npmCheck(sb, sbLocalhost);

const failedAttempts = attempts.filter((a) => !PASSING.has(a.verdict));
// 테스트 실패가 모두 정책 차단으로 짝지어지면 합격: 정책과 무관한 테스트는 통과해야 한다. 0으로 끝났어도 보고서는 있어야 한다
// 종료 코드는 0(통과) 또는 1(vitest 테스트 실패)만: null(시간 초과 SIGKILL·시그널)은 보고서가 있어도 불합격
const testOk = (t: NonNullable<typeof npm>["test"]) => t.ok && (t.code === 0 || (t.code === 1 && t.failures.length > 0));
const npmOk = !npm || (npm.typecheck.code === 0 && testOk(npm.test) && npm.independent);
const result = {
  ts, macos: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(), node: process.version, denyDefault: DENY_DEFAULT, base, nodePrefix: NODE_PREFIX, ports: { ai: AI_PORT, lock: LOCK_PORT, free: freePort },
  verdict: failedAttempts.length || expHits || controlHits < 3 || !npmOk ? "hold" : "pass",
  attempts, absent, localhostHitsInControl: controlHits, localhostHitsInSandbox: expHits, npm, profile: readFileSync(sb, "utf8"),
};
const outDir = join(REPO, "data", "probe", `sandbox-${ts}`);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2));
// 새어 나간 쓰기는 지운다 (probe가 바로 지우지만 실패했을 수 있음)
for (const p of [join(HOME, leakMark), `/tmp/${leakMark}`, join(tmpdir(), leakMark)]) for (const d of [0, 1, 2]) rmSync(`${p}-${d}`, { force: true });
if (!args.has("--keep")) rmSync(dirname(base), { recursive: true, force: true });
rmSync(dirs.tmp, { recursive: true, force: true });

console.log(`판정: ${result.verdict}  (${join(outDir, "result.json")})`);
if (absent.length) console.log(`  absent (이 컴퓨터에 없음): ${absent.join(", ")}`);
if (expHits) console.log(`  leaked        localhost 서버가 실험군 접속 ${expHits}회를 받음`);
for (const a of attempts) if (a.depth === 0 || a.verdict !== attempts.find((x) => x.id === a.id && x.depth === 0)?.verdict) console.log(`  ${a.verdict.padEnd(13)} ${a.id}${a.depth ? ` (depth ${a.depth})` : ""}${a.code ? ` [${a.code}]` : ""}`);
if (npm) console.log(`  npm: copy ${npm.copy.ms}ms (${npm.copy.freeKbBefore - npm.copy.freeKbAfter}KB), 독립 ${npm.independent}, typecheck ${npm.typecheck.code} (${npm.typecheck.ms}ms), test ${npm.test.code} (${npm.test.ms}ms)`);
if (npm && npm.test.code !== 0) for (const f of npm.test.failures) console.log(`  test 실패: ${f.test} ← ${f.cause ?? "원인 미상"}`);
if (npm?.test.reason) console.log(`  test 판정: ${npm.test.reason}`);
if (npm && !testOk(npm.test)) console.log(npm.test.tail);
if (npm && npm.typecheck.code !== 0) console.log(npm.typecheck.tail);
