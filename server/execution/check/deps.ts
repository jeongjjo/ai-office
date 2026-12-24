/**
 * 테스트 실행 의존성 대조 (PR2a 확정): npm lockfile v3만. 자동 설치는 하지 않는다.
 * 원본 W(source)의 실제 node_modules를 후보(candidateDir)의 package.json·lockfile과 대조하고, 통과하면 모듈 전체 해시(depsHash)를 낸다.
 * integrity는 tarball 해시라 설치 뒤 바뀐 파일은 못 잡는다 → 승인 뒤 교체는 depsHash로 잡는다(사본 복사 때 대조).
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { hashEntries } from "../manifest.ts";

/** 복사·해시에서 빼는 캐시 폴더 이름 (어느 깊이든) */
export const MODULE_SKIP: ReadonlySet<string> = new Set([".vite", ".cache"]);

export type DepsResult = { ok: true; depsHash: string } | { ok: false; reasons: string[] };

type LockEntry = { name?: string; version?: string; resolved?: string; integrity?: string; link?: boolean; inBundle?: boolean; optional?: boolean; os?: string[]; cpu?: string[] };
type Lock = { lockfileVersion?: number; packages?: Record<string, LockEntry & Record<string, unknown>> };

const readJson = (f: string): unknown => JSON.parse(readFileSync(f, "utf8"));
const ROOT_KEYS = ["name", "version", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
/** 빈 객체·없음은 같게 본다 (npm은 빈 의존성 목록을 lockfile에 안 쓴다) */
const norm = (v: unknown) => (v && typeof v === "object" && Object.keys(v).length === 0 ? undefined : v);
/** 의존성 목록은 키 순서가 달라도 같다 (package.json 손편집 순서 ≠ lockfile 정렬) */
const canon = (v: unknown) => JSON.stringify(v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);
const sameRoot = (pkg: Record<string, unknown>, root: Record<string, unknown>) => ROOT_KEYS.every((k) => canon(norm(pkg[k])) === canon(norm(root[k])));

/** npm os·cpu 목록 일치 ("!x"는 제외) */
function matches(list: string[] | undefined, v: string): boolean {
  if (!list?.length) return true;
  if (list.includes(`!${v}`)) return false;
  const pos = list.filter((x) => !x.startsWith("!"));
  return pos.length === 0 || pos.includes(v);
}
const forThisPlatform = (e: LockEntry) => matches(e.os, process.platform) && matches(e.cpu, process.arch);
const nameOf = (key: string, e: LockEntry) => e.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);

/** 실제 설치된 패키지 폴더 키(lockfile 형식 "node_modules/a/node_modules/b"). 링크는 links, 폴더가 아닌 항목은 odd로 (따라가거나 readdir하면 밖을 읽거나 ENOTDIR로 터짐) */
function installedKeys(root: string, rel: string, out: Set<string>, links: string[], odd: string[]) {
  const dir = join(root, rel);
  const kind = (p: string) => { const st = lstatSync(p); return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "other"; };
  let k: string;
  try { k = kind(dir); } catch { return; }
  if (k === "link") { links.push(rel); return; }
  if (k !== "dir") { odd.push(rel); return; }
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue; // .bin·.package-lock.json·.cache
    let subs = [name];
    if (name.startsWith("@")) {
      const sk = kind(join(dir, name));
      if (sk === "link") { links.push(`${rel}/${name}`); continue; }
      if (sk !== "dir") { odd.push(`${rel}/${name}`); continue; }
      subs = readdirSync(join(dir, name)).map((n) => `${name}/${n}`);
    }
    for (const sub of subs) {
      const key = `${rel}/${sub}`;
      const kk = kind(join(root, key));
      if (kk === "link") { links.push(key); continue; }
      if (kk !== "dir") { odd.push(key); continue; }
      out.add(key);
      installedKeys(root, `${key}/node_modules`, out, links, odd);
    }
  }
}

export async function checkDeps(source: string, candidateDir: string): Promise<DepsResult> {
  const reasons: string[] = [];
  if (existsSync(join(candidateDir, ".npmrc"))) reasons.push("후보에 .npmrc가 있음");
  let pkg: Record<string, unknown>;
  try { pkg = readJson(join(candidateDir, "package.json")) as Record<string, unknown>; } catch { return { ok: false, reasons: [...reasons, "package.json을 읽을 수 없음"] }; }
  if (pkg.workspaces) reasons.push("workspaces 사용");
  let lock: Lock;
  try { lock = readJson(join(candidateDir, "package-lock.json")) as Lock; } catch { return { ok: false, reasons: [...reasons, "lockfile 없음"] }; }
  if (lock.lockfileVersion !== 3 || !lock.packages) return { ok: false, reasons: [...reasons, "lockfile v3 아님"] };
  const packages = lock.packages;
  if (!sameRoot(pkg, packages[""] ?? {})) reasons.push("package.json과 lockfile 루트가 다름");

  const keys = Object.keys(packages).filter((k) => k !== "");
  for (const k of keys) {
    if (packages[k]!.link) reasons.push(`link 항목: ${k}`);
    else if (!k.startsWith("node_modules/")) reasons.push(`workspaces 사용`);
  }
  const nm = join(source, "node_modules");
  const installed = new Set<string>(), links: string[] = [], odd: string[] = [];
  installedKeys(source, "node_modules", installed, links, odd);
  for (const l of links) reasons.push(`link 항목: ${l}`);
  for (const o of odd) reasons.push(`폴더가 아닌 항목: ${o}`);
  let hidden: Lock["packages"] = {};
  if (keys.length) {
    try { hidden = (readJson(join(nm, ".package-lock.json")) as Lock).packages ?? {}; } catch { reasons.push(".package-lock.json 없음"); }
  }
  for (const k of keys) {
    const e = packages[k]!;
    if (e.link || !k.startsWith("node_modules/")) continue;
    if (!installed.has(k)) {
      if (!(e.optional && !forThisPlatform(e))) reasons.push(`누락: ${k}`);
      continue;
    }
    let real: { name?: string; version?: string } = {};
    try { real = readJson(join(source, k, "package.json")) as typeof real; } catch { /* 아래에서 불일치 */ }
    if (real.name !== nameOf(k, e)) reasons.push(`이름 불일치: ${k}`);
    const h = hidden[k];
    const same = e.inBundle ? h?.version === e.version : h?.version === e.version && h.resolved === e.resolved && h.integrity === e.integrity;
    if (!same || real.version !== e.version) reasons.push(`설치 불일치: ${k}`);
  }
  for (const k of installed) if (!(k in packages)) reasons.push(`목록 밖 패키지: ${k}`);
  const uniq = [...new Set(reasons)];
  return uniq.length ? { ok: false, reasons: uniq } : { ok: true, depsHash: await hashModules(nm) };
}

/** node_modules 전체 해시 (MODULE_SKIP 제외, 워커에서). 없으면 빈 목록 해시 */
export function hashModules(dir: string): Promise<string> {
  if (!existsSync(dir)) return Promise.resolve(hashEntries([]));
  return new Promise((res, rej) => {
    // 서버는 tsx로 돈다: 워커도 --import tsx (Node 타입 제거만으로는 매개변수 속성 때문에 manifest.ts를 못 읽음)
    const w = new Worker(new URL("./hashWorker.ts", import.meta.url), { workerData: dir, execArgv: ["--import", "tsx"] });
    w.once("message", (h: string) => { res(h); void w.terminate(); });
    w.once("error", rej);
    w.once("exit", (c) => { if (c !== 0) rej(new Error(`모듈 해시 워커 종료 ${c}`)); });
  });
}
