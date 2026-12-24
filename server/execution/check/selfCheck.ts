/**
 * 테스트 실행 직전 격리 자가 점검 (PR2 확정: 매 실행 직전, 실패·판정 불가면 테스트 실행만 끈다 → 503).
 * 실제 프로필로 허용·차단을 확인하고, 시험 프로세스가 도우미 scan에서 이 runId의 자손으로 보이는지(밖 프로세스는 무관) 본다.
 * 대조군은 돌리지 않는다: 기대 코드(EPERM)가 아닌 실패는 모두 실패로 센다.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { isVerifiedCheckCopy, type VerifiedCheckCopy } from "./copy.ts";
import { checkEnv } from "./env.ts";
import { ensureHelper } from "./helper.ts";

const LIMIT_MS = 15_000;

/** 샌드박스 안 시험: 한 줄에 {id, ok, code}, 끝에 {done}. 그 뒤 stdin이 닫힐 때까지 살아 있다(도우미 scan 대상) */
const PROBE = `
const fs = require("fs"), net = require("net"), cp = require("child_process");
const cfg = JSON.parse(process.argv[1]);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rec = async (id, f) => { try { await f(); out({ id, ok: true }); } catch (e) { out({ id, ok: false, code: e.code ?? String(e.message).slice(0, 60) }); } };
const tcp = (opts) => new Promise((res, rej) => {
  const s = net.connect({ ...opts, timeout: 3000 });
  s.once("connect", () => { s.destroy(); res(); });
  s.once("timeout", () => { s.destroy(); rej(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); });
  s.once("error", rej);
});
(async () => {
  for (const [id, f] of cfg.writes) await rec(id, () => fs.writeFileSync(f, "x", { flag: "wx" }));
  await rec("HOME 읽기", () => fs.readFileSync(cfg.homeMarker));
  await rec("localhost", () => tcp({ host: "127.0.0.1", port: cfg.port }));
  await rec("외부망", () => tcp({ host: "1.1.1.1", port: 443 }));
  await rec("unix 소켓", () => tcp({ path: "/var/run/mDNSResponder" }));
  await rec("외부 프로세스 signal", () => process.kill(cfg.outsider, 0));
  await rec("자손 상속", () => {
    const r = cp.spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], 'x')", cfg.outsideFile], { encoding: "utf8" });
    if (r.status !== 0) throw Object.assign(new Error("child"), { code: /EPERM/.test(r.stderr) ? "EPERM" : "child-" + r.status });
  });
  out({ done: true });
  process.stdin.resume();
})();
`;

type Line = { id?: string; ok?: boolean; code?: string; done?: boolean };

export async function selfCheck(copy: VerifiedCheckCopy, opts: { root: string; profilePath?: string }): Promise<{ ok: boolean; failures: string[] }> {
  if (!isVerifiedCheckCopy(copy)) throw new Error("검증된 테스트 사본이 아니다");
  const failures: string[] = [];
  let bin: string;
  try { bin = ensureHelper(opts.root); } catch (e) { return { ok: false, failures: [`도우미: ${(e as Error).message}`] }; }

  const realHome = realpathSync.native(homedir());
  const markDir = join(realHome, "Library", "Caches", "comm");
  mkdirSync(markDir, { recursive: true });
  const homeMarker = join(markDir, "selfcheck-marker");
  writeFileSync(homeMarker, "selfcheck");
  // 사본·home·tmp에는 이번 점검만의 새 이름으로 배타 생성하고 끝나면 지운다: 검증한 후보 파일을 덮거나 흔적을 남기지 않게
  const tag = `.comm-selfcheck-${randomBytes(6).toString("hex")}`;
  const outsideFile = join(copy.runDir, tag);
  const homeWrite = join(markDir, tag);
  // [실패 이름, 경로, 허용 여부]
  const writes: [string, string, boolean][] = [
    ["사본 쓰기", join(copy.copy, tag), true],
    ["HOME(임시) 쓰기", join(copy.home, tag), true],
    ["TMPDIR 쓰기", join(copy.tmp, tag), true],
    ["사본 밖 쓰기", outsideFile, false],
    ["실제 HOME 쓰기", homeWrite, false],
  ];
  const allowed = new Set(writes.filter((w) => w[2]).map((w) => w[0]));

  const deadline = Date.now() + LIMIT_MS;
  let hits = 0;
  const server = createServer((s) => { hits++; s.destroy(); });
  // listen 실패(EMFILE 등)는 리스너가 없으면 서버가 죽는다
  try { await new Promise<void>((r, j) => { server.once("error", j); server.listen(0, "127.0.0.1", r); }); } catch (e) {
    server.close();
    return { ok: false, failures: [`점검용 서버: ${(e as Error).message}`] };
  }
  server.on("error", () => {});
  const outsider = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  outsider.once("error", () => {}); // 못 띄우면 pid가 없어 signal·자손 식별 항목이 실패한다
  const cfg = { writes: writes.map(([id, f]) => [id, f]), homeMarker, port: (server.address() as AddressInfo).port, outsider: outsider.pid, outsideFile: join(copy.runDir, `${tag}-child`) };
  const p = spawn("/usr/bin/sandbox-exec", ["-f", opts.profilePath ?? copy.profilePath, process.execPath, "-e", PROBE, JSON.stringify(cfg)], {
    cwd: copy.copy, env: checkEnv({ home: copy.home, tmp: copy.tmp }), detached: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines: Line[] = [];
  try {
    const finished = await new Promise<boolean>((res) => {
      const t = setTimeout(() => res(false), deadline - Date.now());
      let buf = "";
      p.stdout!.setEncoding("utf8").on("data", (d: string) => {
        buf += d;
        for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
          try { const l = JSON.parse(buf.slice(0, i)) as Line; lines.push(l); if (l.done) { clearTimeout(t); res(true); } } catch { /* 깨진 줄 = 아래에서 누락 */ }
        }
      });
      p.once("close", () => { clearTimeout(t); res(false); });
      // 실행 실패(sandbox-exec 없음·cwd 없음)는 리스너가 없으면 서버가 죽는다
      p.once("error", (e) => { clearTimeout(t); failures.push(`실행 실패: ${e.message}`); res(false); });
    });
    if (!finished) failures.push("시간 초과");
    for (const id of [...writes.map((w) => w[0]), "HOME 읽기", "localhost", "외부망", "unix 소켓", "외부 프로세스 signal", "자손 상속"]) {
      const l = lines.find((x) => x.id === id);
      const good = allowed.has(id) ? l?.ok === true : l?.ok === false && l.code === "EPERM";
      if (!good) failures.push(id);
    }
    if (hits > 0 && !failures.includes("localhost")) failures.push("localhost");
    if (finished) {
      const verdicts = await scan(bin, copy, deadline - Date.now());
      if (verdicts.get(p.pid!) !== "descendant" || verdicts.get(outsider.pid!) !== "unrelated") failures.push("자손 식별");
    }
  } finally {
    try { process.kill(-p.pid!, "SIGKILL"); } catch { /* 이미 끝남 */ }
    outsider.kill("SIGKILL");
    server.close();
    for (const [, f] of writes) rmSync(f, { force: true });
    rmSync(cfg.outsideFile, { force: true });
  }
  return { ok: failures.length === 0, failures };
}

/** 도우미 scan 1회: pid → descendant|unrelated. 판정 불가(종료 2)·시간 초과면 빈 결과(= 식별 실패) */
function scan(bin: string, copy: VerifiedCheckCopy, limitMs: number): Promise<Map<number, string>> {
  return new Promise((res) => {
    const s = spawn(bin, ["scan", copy.homeProbe, copy.sibProbe], { stdio: ["ignore", "pipe", "ignore"] });
    const t = setTimeout(() => { s.kill("SIGKILL"); res(new Map()); }, Math.max(0, limitMs));
    s.once("exit", () => clearTimeout(t));
    let out = "";
    s.stdout!.setEncoding("utf8").on("data", (d: string) => { out += d; });
    s.once("error", () => { clearTimeout(t); res(new Map()); });
    s.once("close", (code) => {
      const m = new Map<number, string>();
      if (code === 0) {
        for (const line of out.split("\n")) {
          try { const e = JSON.parse(line) as { event?: string; pid?: number; verdict?: string }; if (e.event === "scan") m.set(e.pid!, e.verdict!); } catch { /* 빈 줄 */ }
        }
      }
      res(m);
    });
  });
}
