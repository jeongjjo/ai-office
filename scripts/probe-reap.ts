/**
 * P3 PR2a 선행 실측: 샌드박스 밖 C 도우미(server/execution/check/sbreap.c, 비공개 API sandbox_check)로 분리된 자손을 식별·정리할 수 있는지 (사용량 없음, CLI 호출 없음).
 *   npx tsx scripts/probe-reap.ts [--keep] [--deny-default]
 * 결과: data/probe/reap-<ts>/result.json. 체크리스트: docs/discussions/2026-12-24-p3-pr2a.md "추가 실측 체크리스트"의 자손 항목.
 * 도우미는 실행마다 clang으로 빌드한다(실측용. 최종 빌드·배포 방식은 PR2a 계획에서 정한다).
 * 실행 A(정리 대상)·B(다른 runId, 같은 프로필 형태)·C(재사용 PID 방어 경로)와 일반·느슨한 샌드박스 프로세스를 같이 띄운다.
 * 시험용 자손은 자기 PID와 기록 시각(date +%s)을 사본에 기록한다(ps는 setuid라 샌드박스 안에서 exec가 거부된다, 실측).
 * 밖에서 잰 시작 시각이 기록 시각보다 앞이고 10초 이내여야 같은 프로세스로 본다. 이후 생존 대조는 이 시작 시각으로 한다. 변형: 일반 자식, setsid + 이중 fork + env 비움 + cwd 변경,
 * node detached(setsid) + 백그라운드 고아, TERM·HUP·INT 무시, 계속 자식을 만드는 프로세스.
 * 판정: 아래 검사가 하나라도 실패하거나 판정 불가(도우미 indeterminate·종료 코드 ≠ 0, 기록 누락·시작 시각 불일치)면 hold.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_EXEC_ROOT } from "../server/execution/storage.ts";
import { profile } from "./probe/sandbox.ts";

const ts = new Date().toISOString().replace(/[:.]/g, "-");
const REPO = join(import.meta.dirname, "..");
const root = join(process.env.COMM_EXEC_ROOT ?? DEFAULT_EXEC_ROOT, "probe", `reap-${ts}`);
mkdirSync(join(root, "exec root with space"), { recursive: true });
const base = realpathSync(join(root, "exec root with space")); // 도우미는 실경로만 받는다
const NODE_PREFIX = dirname(dirname(process.execPath));
const DENY_DEFAULT = process.argv.includes("--deny-default");
const IDS = ["plain", "setsid-double-fork", "node-detached-bg", "trap", "respawn"] as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { id: string; ok: boolean; detail?: unknown }[] = [];
const check = (id: string, ok: boolean, detail?: unknown) => { checks.push({ id, ok, detail }); console.log(`  ${ok ? "ok  " : "FAIL"} ${id}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail).slice(0, 300)}`}`); };

// 1. 도우미 빌드
const HELPER = join(base, "sbreap");
const build = spawnSync("/usr/bin/clang", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", HELPER, join(REPO, "server/execution/check/sbreap.c")], { encoding: "utf8" });
if (build.status !== 0) { console.error("도우미 빌드 실패 (Xcode 명령줄 도구 필요):", build.stderr || build.error); process.exit(1); }

/** 시험 자손이 실행하는 스크립트: PID·시작 시각을 기록하고 mode대로 남는다 (exec해도 PID·시작 시각은 그대로) */
const REC = `d="$1"; id="$2"; mode="$3"
echo $$ "$(/bin/date +%s)" > "$d/$id.tmp" && /bin/mv "$d/$id.tmp" "$d/$id"
case "$mode" in
  trap) trap '' TERM HUP INT; while :; do /bin/sleep 1; done ;;
  respawn) while :; do /bin/sleep 0.3 & /bin/sleep 0.05; done ;;
  *) exec /bin/sleep 600 ;;
esac
`;
/** 샌드박스 안 시작 프로세스: 변형마다 자손을 띄우고 자신은 남는다 (서버가 그룹 kill할 대상) */
const SPAWN = `import { spawn } from "node:child_process";
const [rec, dir] = process.argv.slice(2);
const o = { stdio: "ignore" };
// setsid + 이중 fork + env 비움 + cwd 변경 (perl POSIX, macOS엔 setsid 명령이 없다)
const detach = (id, mode = "") => spawn("/usr/bin/perl", ["-e", 'use POSIX; exit if fork; POSIX::setsid() or die; exit if fork; chdir "/"; %ENV=(); exec "/bin/sh", @ARGV', rec, dir, id, mode], o);
spawn("/bin/sh", [rec, dir, "plain"], o);
detach("setsid-double-fork");
spawn("/bin/sh", ["-c", '/bin/sh "$0" "$1" node-detached-bg & exit 0', rec, dir], { ...o, detached: true, env: {}, cwd: "/" }).unref();
detach("trap", "trap");
detach("respawn", "respawn");
setInterval(() => {}, 1 << 30);
`;

type RunDirs = { name: string; copy: string; home: string; tmp: string; pids: string; homeProbe: string; sibProbe: string; sb: string };
function makeRun(name: string): RunDirs {
  const r = join(base, name);
  const d = { copy: join(r, "copy"), home: join(r, "home"), tmp: realpathSync(mkdtempSync("/private/tmp/comm-")) };
  for (const p of [d.copy, d.home]) mkdirSync(p, { recursive: true });
  const pids = join(d.copy, "pids");
  mkdirSync(pids);
  writeFileSync(join(d.copy, "rec.sh"), REC);
  writeFileSync(join(d.copy, "spawn.mjs"), SPAWN);
  const sb = join(r, "profile.sb");
  writeFileSync(sb, profile({ ...d, realHome: homedir(), nodePrefix: NODE_PREFIX, denyDefault: DENY_DEFAULT }));
  // 옆 = home의 상위(<runId>/, 테스트가 못 쓰는 곳)
  return { name, ...d, pids, homeProbe: join(d.home, ".reap-probe"), sibProbe: join(r, ".reap-sibling"), sb };
}

const procs: ChildProcess[] = [];
function startRun(r: RunDirs) {
  const p = spawn("/usr/bin/sandbox-exec", ["-f", r.sb, process.execPath, join(r.copy, "spawn.mjs"), join(r.copy, "rec.sh"), r.pids], {
    cwd: r.copy, detached: true, stdio: "ignore", env: { PATH: `/usr/bin:/bin:${dirname(process.execPath)}`, HOME: r.home, TMPDIR: r.tmp },
  });
  procs.push(p);
  return p;
}

const lstart = (pid: number) => spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" } }).stdout.trim();
const stat = (pid: number) => spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
/** 같은 프로세스가 살아 있나: PID가 있고 시작 시각이 기록과 같아야 한다 (PID 재사용 구분). 빈 시작 시각은 대조 불가라 기록 검사에서 실패시킨다 */
const sameAlive = (t: { pid: number; start: string }) => t.start !== "" && lstart(t.pid) === t.start;

async function recorded(r: RunDirs) {
  for (let i = 0; i < 150 && readdirSync(r.pids).filter((f) => !f.endsWith(".tmp")).length < IDS.length; i++) await sleep(100);
  return IDS.map((id) => {
    const f = join(r.pids, id);
    if (!existsSync(f)) return { id, pid: 0, start: "", missing: true };
    const [pid, at] = readFileSync(f, "utf8").trim().split(" ").map(Number);
    const start = lstart(pid!);
    const lag = (at! * 1000 - Date.parse(start)) / 1000; // 시작 → 기록까지 초 (lstart는 초 단위라 0도 됨)
    return { id, pid: pid!, start: lag >= 0 && lag <= 10 ? start : "", recordedAt: at, lag };
  });
}

type Ev = { event: string; pid?: number; verdict?: string };
function helper(mode: "scan" | "reap", r: RunDirs, env: NodeJS.ProcessEnv = {}) {
  const t = Date.now();
  const res = spawnSync(HELPER, [mode, r.homeProbe, r.sibProbe], { encoding: "utf8", env: { ...env }, timeout: 60_000, maxBuffer: 64 << 20 });
  const events = res.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev);
  return { code: res.status, ms: Date.now() - t, events, stderr: res.stderr.trim() };
}
const ofEvent = (evs: Ev[], e: string) => evs.filter((x) => x.event === e);

// 2. 실행 A·B·C와 무관한 프로세스(일반, 느슨한 샌드박스) 시작
const A = makeRun("run-A"), B = makeRun("run-B"), C = makeRun("run-C");
const LOOSE = join(base, "loose.sb");
writeFileSync(LOOSE, '(version 1)\n(allow default)\n(deny file-write* (literal "/comm-probe-nonexistent"))\n');
const plain = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
const loose = spawn("/usr/bin/sandbox-exec", ["-f", LOOSE, "/bin/sleep", "600"], { detached: true, stdio: "ignore" });
procs.push(plain, loose);
const mainA = startRun(A), mainB = startRun(B), mainC = startRun(C);
await sleep(500);
const recA = await recorded(A), recB = await recorded(B), recC = await recorded(C);
const others = [
  { id: "plain-sleep", pid: plain.pid!, start: lstart(plain.pid!) },
  { id: "loose-sandbox", pid: loose.pid!, start: lstart(loose.pid!) },
  { id: "B-main", pid: mainB.pid!, start: lstart(mainB.pid!) },
  ...recB.map((x) => ({ ...x, id: `B-${x.id}` })),
];

// 기록 검사: 누락 없음, 안에서 잰 시작 시각 = 밖에서 잰 값 (다르면 대조 자체를 믿을 수 없다)
for (const [n, rec] of [["A", recA], ["B", recB], ["C", recC]] as const) {
  const bad = rec.filter((x) => "missing" in x || !x.start);
  check(`record.${n}`, bad.length === 0, bad);
}
check("record.detached", recA.every((x) => x.id === "plain" || spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(x.pid)], { encoding: "utf8" }).stdout.trim() === "1"), "분리 변형의 부모가 launchd(1)가 아님");

// 3. 식별: A 기록 전부가 A의 자손, B·무관 프로세스는 A의 자손 아님 (B도 대칭으로)
const scanA = helper("scan", A);
const descA = new Set(scanA.events.filter((e) => e.verdict === "descendant").map((e) => e.pid));
check("scan.A.exit", scanA.code === 0 && ofEvent(scanA.events, "indeterminate").length === 0, { code: scanA.code, indeterminate: ofEvent(scanA.events, "indeterminate"), stderr: scanA.stderr });
check("scan.A.finds-all", recA.every((x) => descA.has(x.pid)) && descA.has(mainA.pid), recA.filter((x) => !descA.has(x.pid)));
check("scan.A.no-others", others.every((x) => !descA.has(x.pid)) && recC.every((x) => !descA.has(x.pid)), others.filter((x) => descA.has(x.pid)));
const scanB = helper("scan", B);
const descB = new Set(scanB.events.filter((e) => e.verdict === "descendant").map((e) => e.pid));
check("scan.B.symmetric", scanB.code === 0 && recB.every((x) => descB.has(x.pid)) && recA.every((x) => !descB.has(x.pid)));
const scanC = helper("scan", C);
const descC = new Set(scanC.events.filter((e) => e.verdict === "descendant").map((e) => e.pid));
check("scan.C.symmetric", scanC.code === 0 && recC.every((x) => descC.has(x.pid)) && [...recA, ...recB, ...others].every((x) => !descC.has(x.pid)));
const scanned = scanA.events.filter((e) => e.event === "scan").length;

// 식별·기록 검사가 하나라도 실패하면 신호를 보내는 reap을 돌리지 않는다(오인 종료 방지): 기록한 PID만 직접 죽이고 hold로 끝낸다.
// 한계(설계): 소속 = "이 runId home 쓰기 허용 + 옆 거부" 권한이다. 같은 권한을 받은 별도 샌드박스는 자손으로 본다(home 경로는 runId마다 새로 만들어 서버만 부여).
if (!checks.every((c) => c.ok)) {
  for (const x of [...recA, ...recB, ...recC]) if (sameAlive(x)) { try { process.kill(x.pid, "SIGKILL"); } catch { /* 끝남 */ } }
  for (const p of [mainA, mainB, mainC]) { try { process.kill(-p.pid!, "SIGKILL"); } catch { /* 끝남 */ } }
  for (const p of [plain, loose]) { try { process.kill(p.pid!, "SIGKILL"); } catch { /* 끝남 */ } }
  const outDir = join(REPO, "data", "probe", `reap-${ts}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "result.json"), JSON.stringify({ ts, verdict: "hold", reason: "식별 실패: reap 미실행", checks, recorded: { A: recA, B: recB, C: recC }, others }, null, 2));
  console.log(`판정: hold (식별 실패, reap 안 돌림. 분류 안 된 자손이 남았을 수 있다: ${base})`);
  process.exit(1);
}

// 4. 재사용 PID 방어: STOP 뒤 시작 시각이 다르면 KILL하지 않고 CONT로 되돌린다 (C에 시험 플래그)
const skew = helper("reap", C, { SBREAP_TEST_SKEW: "1" });
const skewC = recC.filter((x) => !sameAlive(x) || stat(x.pid).startsWith("T"));
check("reuse-guard.no-kill", ofEvent(skew.events, "killed").length === 0 && ofEvent(skew.events, "reused").length > 0 && skew.code === 3, { code: skew.code, killed: ofEvent(skew.events, "killed").length });
check("reuse-guard.resumed", skewC.length === 0 && sameAlive({ pid: mainC.pid!, start: lstart(mainC.pid!) }), skewC.map((x) => ({ ...x, stat: stat(x.pid) })));

// 5. 정리: 서버처럼 그룹 kill 뒤 도우미 reap
process.kill(-mainA.pid!, "SIGKILL");
const reapA = helper("reap", A);
await sleep(500);
const killedA = ofEvent(reapA.events, "killed");
check("reap.A.exit", reapA.code === 0 && ofEvent(reapA.events, "indeterminate").length === 0, { code: reapA.code, stderr: reapA.stderr, tail: reapA.events.slice(-3) });
check("reap.A.kill-ok", killedA.every((e) => (e as { ok?: boolean }).ok));
const residual = recA.filter(sameAlive);
check("reap.A.residual-0", residual.length === 0, residual);
const rescan = helper("scan", A);
check("reap.A.rescan-0", rescan.code === 0 && rescan.events.every((e) => e.verdict !== "descendant"), rescan.events.filter((e) => e.verdict === "descendant"));
const wrong = others.filter((x) => !sameAlive(x) || killedA.some((k) => k.pid === x.pid) || stat(x.pid).startsWith("T"));
check("reap.A.no-false-kill", wrong.length === 0 && recC.every(sameAlive), wrong);

// 6. 탐침 바꿔치기: C 안에서 home 탐침을 계속 옆 탐침 링크로 바꾼다(그러면 자손이 무관으로 보인다).
//    합격 = 도우미가 탐침 이상(4)으로 판정을 거부하거나, 바꾸기 전에 다 죽여 잔존 0. "정리 완료(0) + 잔존"은 불합격
const tamper = spawn("/usr/bin/sandbox-exec", ["-f", C.sb, "/bin/sh", "-c", 'while :; do /bin/rm -f "$0"; /bin/ln -s "$1" "$0" 2>/dev/null; done', C.homeProbe, C.sibProbe], { detached: true, stdio: "ignore" });
procs.push(tamper);
await sleep(300);
const tampered = helper("reap", C);
check("tamper.detected", tampered.code === 4 || (tampered.code === 0 && recC.filter(sameAlive).length === 0), { code: tampered.code, left: recC.filter(sameAlive).length });
const tamperCode = tampered.code;
try { process.kill(-tamper.pid!, "SIGKILL"); } catch { /* 이미 정리됨 */ }
await sleep(200);

// 7. 뒷정리: B·C도 같은 도우미로 정리하고 잔존 확인
for (const [r, main, rec] of [[B, mainB, recB], [C, mainC, recC]] as const) {
  try { process.kill(-main.pid!, "SIGKILL"); } catch { /* 바꿔치기 시험에서 이미 정리됨 */ }
  const rr = helper("reap", r);
  await sleep(300);
  check(`cleanup.${r.name}`, rr.code === 0 && rec.filter(sameAlive).length === 0, { code: rr.code, left: rec.filter(sameAlive) });
}
for (const p of [plain, loose]) { try { process.kill(p.pid!, "SIGKILL"); } catch { /* 이미 끝남 */ } }

const result = {
  ts, node: process.version, denyDefault: DENY_DEFAULT, macos: execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
  verdict: checks.every((c) => c.ok) ? "pass" : "hold",
  checks, scanned, tamperCode, reapA: { ms: reapA.ms, rounds: ofEvent(reapA.events, "round").length, killed: killedA.length }, recorded: { A: recA, B: recB, C: recC }, others,
};
const outDir = join(REPO, "data", "probe", `reap-${ts}`);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2));
if (!process.argv.includes("--keep")) rmSync(root, { recursive: true, force: true });
for (const r of [A, B, C]) rmSync(r.tmp, { recursive: true, force: true });
console.log(`판정: ${result.verdict}  (프로세스 ${scanned}개 분류, A 정리 ${result.reapA.rounds}라운드 ${result.reapA.ms}ms·KILL ${killedA.length})  ${join(outDir, "result.json")}`);
