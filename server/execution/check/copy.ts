/**
 * 테스트 사본 준비 (P3 PR2a). prepareCheckCopy만 VerifiedCheckCopy를 만든다(WeakSet 등록, 위조·복제 객체는 통과 못 함).
 * runDir = <root>/checks/<id>/<runId>/{copy,home,profile.sb,.comm-check,.reap-sibling}, tmp = 짧은 /private/tmp/comm-XXXXXX(unix 소켓 104바이트 한도).
 * 소유 표시 .comm-check는 runDir에 둔다(프로필상 테스트가 못 씀). tmp 경로도 여기에 기록한다: tmp 안 표시는 테스트가 바꿀 수 있어 믿지 않는다.
 * 순서: runDir(배타) → tmp → 표시 → 후보 복사·해시 대조 → node_modules 링크 검사·복사·해시 대조 → 스크립트 확인 → 프로필. 실패하면 이번에 만든 것만 지운다.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { hashEntries, scanTree, WORKSPACE_MARKER, type Entry } from "../manifest.ts";
import { executionPaths, within } from "../storage.ts";
import { copyTree, WorkspaceOwnershipError } from "../workspace.ts";
import { hashModules, MODULE_SKIP } from "./deps.ts";
import { checkProfile } from "./profile.ts";

export const CHECK_MARKER = ".comm-check";
const SHORT_TMP = /^\/private\/tmp\/comm-[A-Za-z0-9]{6}$/;

export interface CheckInput {
  root: string; // resolveStorageRoot 결과(실경로)
  id: string;
  runId: string;
  candidateDir: string; // 고정된 후보 사본
  candidateHash: string; // candidateHashOf(후보) — 승인 때 값
  source: string; // 원본 W (node_modules가 있는 곳)
  depsHash: string; // checkDeps 결과
  script: "typecheck" | "test";
}

export interface VerifiedCheckCopy {
  readonly id: string;
  readonly runId: string;
  readonly runDir: string;
  readonly copy: string;
  readonly home: string;
  readonly tmp: string;
  readonly profilePath: string;
  readonly homeProbe: string;
  readonly sibProbe: string;
  readonly script: "typecheck" | "test";
  readonly scriptBody: string;
  readonly hooks: { readonly pre?: string; readonly post?: string };
}

export interface CheckMarker { id: string; runId: string; tmp: string; createdAt: string }

export class CheckCopyError extends Error {}

const VERIFIED = new WeakSet<object>();
export const isVerifiedCheckCopy = (x: unknown): x is VerifiedCheckCopy => typeof x === "object" && x !== null && VERIFIED.has(x);
/** 실행은 사본당 한 번: 검증된 사본이면 등록을 지우고 true (재사용하면 앞 실행의 산출물 위에서 돈다) */
export const consumeCheckCopy = (x: unknown): x is VerifiedCheckCopy => typeof x === "object" && x !== null && VERIFIED.delete(x);

/** 후보 전체 해시 (소유 표시 제외). PR2b가 승인에 묶는다 */
export const candidateHashOf = (dir: string): string => hashEntries(scanTree(dir).filter((e) => e.path !== WORKSPACE_MARKER));

const skipped = (e: Entry) => e.path.split("/").some((s) => MODULE_SKIP.has(s));

export async function prepareCheckCopy(input: CheckInput): Promise<VerifiedCheckCopy> {
  const runDir = executionPaths(input.root, input.id).check(input.runId);
  mkdirSync(dirname(runDir), { recursive: true });
  try {
    mkdirSync(runDir); // 이미 있으면 EEXIST: 남의 사본을 재사용하지 않는다
  } catch (e) {
    throw new CheckCopyError(`테스트 사본 폴더가 이미 있다: ${runDir} (${(e as Error).message})`);
  }
  let tmp: string | undefined;
  try {
    tmp = realpathSync.native(mkdtempSync("/private/tmp/comm-"));
    const marker: CheckMarker = { id: input.id, runId: input.runId, tmp, createdAt: new Date().toISOString() };
    writeFileSync(join(runDir, CHECK_MARKER), JSON.stringify(marker), { flag: "wx" });
    const copy = join(runDir, "copy"), home = join(runDir, "home");
    mkdirSync(copy);
    mkdirSync(home);

    const cand = scanTree(input.candidateDir).filter((e) => e.path !== WORKSPACE_MARKER);
    if (cand.some((e) => e.path === "node_modules")) throw new CheckCopyError("후보에 node_modules가 있다 (의존성은 원본에서만 복사)");
    if (hashEntries(cand) !== input.candidateHash) throw new CheckCopyError("후보가 승인 때와 다르다");
    try {
      copyTree(input.candidateDir, copy, cand);
    } catch (e) {
      throw new CheckCopyError(`후보 복사 실패: ${(e as Error).message}`);
    }
    if (candidateHashOf(copy) !== input.candidateHash) throw new CheckCopyError("복사한 후보가 승인 때와 다르다");

    const nmSrc = join(input.source, "node_modules");
    const hasModules = (() => { try { return lstatSync(nmSrc).isDirectory(); } catch { return false; } })();
    if (hasModules) {
      const mods = scanTree(nmSrc, (e) => (MODULE_SKIP.has(e.path.split("/").pop()!) ? "skip" : undefined)).filter((e) => !skipped(e));
      // 절대 링크는 원본 안을 가리켜도 거부: 링크 문자열을 그대로 복사하므로 사본에서도 원본을 가리킨다.
      // 상대 링크는 문자열로 판정하지 않는다(대소문자·NFD·중간 링크로 어긋남): 아래 사본 실경로 검사 하나로 본다
      const outside = mods.find((e) => e.kind === "link" && isAbsolute(e.target!));
      if (outside) throw new CheckCopyError(`node_modules 밖을 가리키는 링크: ${outside.path}`);
      const other = mods.find((e) => e.kind === "other");
      if (other) throw new CheckCopyError(`node_modules에 특수 파일: ${other.path}`);
      mkdirSync(join(copy, "node_modules"));
      copyTree(nmSrc, join(copy, "node_modules"), mods, { links: true });
      // 문자열 검사는 중간 링크를 안 따라간다(a → ".", b → "a/../x"면 실제는 밖): 사본에서 실제 대상을 확인한다. 확인 못 하는 링크도 거부
      const nmCopy = realpathSync.native(join(copy, "node_modules"));
      for (const e of mods) {
        if (e.kind !== "link") continue;
        let real: string;
        // .native = OS 해석(realpath(3)): JS 구현은 링크 대상을 path.resolve로 먼저 정규화해 "a/.."를 a를 따라가기 전에 지운다
        try { real = realpathSync.native(join(nmCopy, e.path)); } catch { throw new CheckCopyError(`node_modules 링크 대상을 확인할 수 없다: ${e.path}`); }
        if (!within(nmCopy, real)) throw new CheckCopyError(`node_modules 밖을 가리키는 링크: ${e.path}`);
      }
    }
    if ((await hashModules(join(copy, "node_modules"))) !== input.depsHash) throw new CheckCopyError("의존성(node_modules)이 승인 때와 다르다");

    let scripts: Record<string, unknown> = {};
    try { scripts = (JSON.parse(readFileSync(join(copy, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { /* 아래에서 거부 */ }
    const body = scripts[input.script];
    if (typeof body !== "string") throw new CheckCopyError(`package.json에 ${input.script} 스크립트가 없다`);
    const hook = (k: string) => (typeof scripts[k] === "string" ? (scripts[k] as string) : undefined);
    const hooks = Object.fromEntries(Object.entries({ pre: hook(`pre${input.script}`), post: hook(`post${input.script}`) }).filter(([, v]) => v !== undefined));

    const profilePath = join(runDir, "profile.sb");
    writeFileSync(profilePath, checkProfile({ copy, home, tmp, realHome: realpathSync.native(homedir()), nodePrefix: dirname(dirname(process.execPath)) }), { flag: "wx" });
    const c: VerifiedCheckCopy = Object.freeze({
      id: input.id, runId: input.runId, runDir, copy, home, tmp, profilePath,
      homeProbe: join(home, ".reap-probe"), sibProbe: join(runDir, ".reap-sibling"),
      script: input.script, scriptBody: body, hooks: Object.freeze(hooks),
    });
    VERIFIED.add(c);
    return c;
  } catch (e) {
    rmSync(runDir, { recursive: true, force: true });
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/** 테스트가 쓰기 금지(0555)·변경 금지(uchg)로 만든 폴더도 지운다. 링크는 따라가지 않는다 */
function forceRemove(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch { /* 권한 복구 뒤 재시도 */ }
  spawnSync("/usr/bin/chflags", ["-R", "-P", "nouchg", dir]);
  const walk = (d: string) => {
    chmodSync(d, 0o700);
    for (const n of readdirSync(d)) { const p = join(d, n); if (lstatSync(p).isDirectory()) walk(p); }
  };
  walk(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** 소유 표시가 맞을 때만 runDir과 표시의 tmp를 지운다. 없으면 false. 표시가 안 맞으면 아무것도 지우지 않고 WorkspaceOwnershipError */
export function removeCheckRun(root: string, id: string, runId: string): boolean {
  const runDir = executionPaths(root, id).check(runId);
  let isDir: boolean;
  try {
    isDir = lstatSync(runDir).isDirectory();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  if (!isDir) throw new WorkspaceOwnershipError(runDir, "링크이거나 폴더가 아님");
  let m: Partial<CheckMarker>;
  try {
    const f = join(runDir, CHECK_MARKER);
    if (!lstatSync(f).isFile()) throw new Error("일반 파일 아님");
    m = JSON.parse(readFileSync(f, "utf8"));
  } catch (e) {
    throw new WorkspaceOwnershipError(runDir, `소유 표시 없음: ${(e as Error).message}`);
  }
  if (m.id !== id || m.runId !== runId) throw new WorkspaceOwnershipError(runDir, "소유 표시가 이 실행의 것이 아님");
  if (typeof m.tmp !== "string" || !SHORT_TMP.test(m.tmp)) throw new WorkspaceOwnershipError(runDir, `임시 폴더 경로가 올바르지 않음: ${String(m.tmp)}`);
  let tmpExists = true;
  try {
    const st = lstatSync(m.tmp);
    if (!st.isDirectory() || st.uid !== process.getuid!()) throw new WorkspaceOwnershipError(m.tmp, "링크이거나 내 폴더가 아님");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    tmpExists = false;
  }
  if (tmpExists) forceRemove(m.tmp);
  // 테스트가 쓸 수 있는 곳부터 지우고 소유 표시는 마지막에: 중간에 실패해도 표시가 남아 다시 정리할 수 있다
  for (const d of ["copy", "home"]) forceRemove(join(runDir, d));
  rmSync(runDir, { recursive: true, force: true });
  try { if (readdirSync(dirname(runDir)).length === 0) rmdirSync(dirname(runDir)); } catch { /* 이미 없음 */ }
  return true;
}
