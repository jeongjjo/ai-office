/**
 * 원본·사본 목록과 해시 (실행 모드 무결성의 기준).
 * - 항목은 경로·내용 해시·모드(+종류·링크 대상)만 넣는다. 시각은 넣지 않는다(복사·clonefile이 바꿈).
 * - 링크는 따라가지 않고 대상 문자열만 기록한다(readlink).
 * - baselineHash = 원본 전체(제외 파일 포함, .env·.git/index·node_modules·comm data/까지). 승인 뒤 원본이 바뀌었는지 판정한다.
 * - copyHash = 복사 대상만. 사본·스냅샷이 승인된 내용 그대로인지 판정한다. 둘은 대상이 달라 서로 비교하지 않는다.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { COMM_REPO, within } from "./storage.ts";

export type EntryKind = "file" | "dir" | "link" | "other";
/** hash: 파일 = 내용 sha256, 링크 = 대상 문자열 sha256, 폴더·특수 파일 = "". size는 해시에 넣지 않는다(내용에서 나옴) */
export interface Entry { path: string; kind: EntryKind; mode: number; hash: string; size: number; target?: string }
/** 외부 보존용 무결성 항목. 제외 파일은 경로·해시·모드만 (링크 대상·크기도 안 남김) */
export type IntegrityEntry = Entry | Pick<Entry, "path" | "hash" | "mode">;
export interface Excluded { path: string; reason: string }

export interface ScanResult {
  baselineHash: string;
  integrityEntries: IntegrityEntry[];
  copyHash: string;
  copyEntries: Entry[];
  excluded: Excluded[]; // 제외된 최상위 경로만 (폴더 안 항목은 따로 안 나열)
  fileCount: number;
  byteCount: number;
}

/** 승인·리뷰가 지금 원본·후보와 맞지 않는다. paths = 바뀐 경로 (409 변환은 PR2) */
export class StaleApprovalError extends Error {
  constructor(message: string, readonly paths: string[] = []) {
    super(paths.length ? `${message}: ${paths.slice(0, 20).join(", ")}${paths.length > 20 ? ` 외 ${paths.length - 20}개` : ""}` : message);
  }
}

/** 사본 루트의 comm 소유 표시 파일. 원본에 같은 이름이 있으면 복사하지 않는다 */
export const WORKSPACE_MARKER = ".comm-workspace";

export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

const CHUNK = 1 << 20;
// O_NOFOLLOW: 검사 뒤 링크로 바뀌면 따라가지 않고 ELOOP. O_NONBLOCK: FIFO로 바뀌어도 open이 멈추지 않음
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** 파일 내용 해시를 핸들 하나로 읽는다. 일반 파일이 아니면 예외 (스캔 중 바뀜) */
export function hashFile(abs: string): { hash: string; size: number; mode: number } {
  const fd = openSync(abs, OPEN_FLAGS);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`스캔 중 파일 종류가 바뀜: ${abs}`);
    const h = createHash("sha256");
    const buf = Buffer.allocUnsafe(CHUNK);
    let size = 0;
    for (let n; (n = readSync(fd, buf, 0, CHUNK, null)) > 0; size += n) h.update(buf.subarray(0, n));
    return { hash: h.digest("hex"), size, mode: st.mode & 0o7777 };
  } finally {
    closeSync(fd);
  }
}

/** 폴더 전체를 링크를 따라가지 않고 순회한다. 경로는 "/" 구분 상대경로, 코드 단위 순(부모가 자식보다 앞) */
export function scanTree(dir: string, onEntry?: (e: Entry) => "skip" | void): Entry[] {
  const out: Entry[] = [];
  const visit = (rel: string) => {
    const abs = join(dir, rel);
    for (const name of readdirSync(abs).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const p = join(dir, r);
      const st = lstatSync(p);
      let e: Entry;
      if (st.isSymbolicLink()) {
        const target = readlinkSync(p);
        e = { path: r, kind: "link", mode: st.mode & 0o7777, hash: sha256(target), size: 0, target };
      } else if (st.isFile()) {
        e = { path: r, kind: "file", ...hashFile(p) };
      } else if (st.isDirectory()) {
        e = { path: r, kind: "dir", mode: st.mode & 0o7777, hash: "", size: 0 };
      } else {
        e = { path: r, kind: "other", mode: st.mode & 0o7777, hash: "", size: 0 };
      }
      out.push(e);
      const skip = onEntry?.(e) === "skip";
      if (e.kind === "dir" && !skip) visit(r);
    }
  };
  visit("");
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 항목 목록 해시: 경로·종류·모드·내용 해시·링크 대상만 (시각·크기 제외) */
export function hashEntries(entries: readonly Entry[]): string {
  const h = createHash("sha256");
  for (const e of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(`${JSON.stringify([e.path, e.kind, e.mode, e.hash, e.target ?? null])}\n`);
  }
  return h.digest("hex");
}

// 어느 깊이든 이 이름이면 폴더째 제외한다 (.git은 서브모듈의 .git 파일도)
const EXCLUDED_NAMES = new Set([".git", "node_modules", "dist", "build", "coverage", ".cache", ".next", ".turbo", ".parcel-cache"]);
const SECRET_PATTERNS = [/^\.env/, /\.(pem|key|p12|pfx)$/i, /^id_[a-z0-9]+(\.pub)?$/, /^\.(npmrc|netrc|pgpass)$/, /^credentials/i];

/** 제외 사유 (없으면 복사 대상). commRel = 원본 기준 comm 저장소 상대경로 (원본이 comm이거나 그 상위일 때) */
export function excludedReason(e: Pick<Entry, "path" | "kind">, commRel?: string): string | undefined {
  const parts = e.path.split("/");
  const name = parts[parts.length - 1]!;
  if (e.path === WORKSPACE_MARKER) return "comm 소유 표시";
  if (e.kind === "link") return "링크";
  if (e.kind === "other") return "특수 파일";
  if (EXCLUDED_NAMES.has(name)) return "기본 제외";
  if (SECRET_PATTERNS.some((re) => re.test(name))) return "비밀 파일 이름";
  // Claude CLI가 cwd의 프로젝트 설정(훅 포함)을 읽는다 → 원본 설정이 사본에서 실행되지 않게 항상 뺀다
  if (parts.length >= 2 && parts[parts.length - 2] === ".claude" && /^settings.*\.json$/.test(name)) return "Claude 프로젝트 설정";
  if (commRel !== undefined && (e.path === join(commRel, "data") || e.path === join(commRel, "workspaces"))) return "comm 기록";
  return undefined;
}

/** 원본(실경로) 기준 comm 저장소 상대경로. comm이 원본 안에 있을 때만 (excludedReason의 commRel) */
export function commRelOf(src: string, commRepo = COMM_REPO): string | undefined {
  let comm: string | undefined;
  try { comm = realpathSync(commRepo); } catch { /* 없음 */ }
  return comm && within(src, comm) ? relative(src, comm) : undefined;
}

/** 원본 전체를 스캔한다. 제외 폴더 안도 끝까지 들어가 baselineHash에 넣는다 */
export function scanSource(source: string, opts: { commRepo?: string } = {}): ScanResult {
  const src = realpathSync(source);
  const commRel = commRelOf(src, opts.commRepo);
  const excluded: Excluded[] = [];
  const excludedPaths = new Set<string>();
  let fileCount = 0;
  let byteCount = 0;
  const all = scanTree(src, (e) => {
    if (e.kind === "file") (fileCount++, (byteCount += e.size));
    const parent = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : undefined;
    if (parent !== undefined && excludedPaths.has(parent)) {
      excludedPaths.add(e.path); // 제외 폴더 안: 상속
      return;
    }
    const reason = excludedReason(e, commRel);
    if (reason) {
      excludedPaths.add(e.path);
      excluded.push({ path: e.path, reason });
    }
  });
  const copyEntries = all.filter((e) => !excludedPaths.has(e.path));
  const integrityEntries = all.map((e): IntegrityEntry => (excludedPaths.has(e.path) ? { path: e.path, hash: e.hash, mode: e.mode } : e));
  return {
    baselineHash: hashEntries(all), integrityEntries, copyHash: hashEntries(copyEntries), copyEntries,
    excluded: excluded.sort((a, b) => (a.path < b.path ? -1 : 1)), fileCount, byteCount,
  };
}

const sig = (e: IntegrityEntry) => `${e.hash}:${e.mode}:${"kind" in e ? e.kind : ""}:${"target" in e ? (e.target ?? "") : ""}`;

/** 두 목록 사이에 추가·삭제·변경된 경로 (승인 무효 사유 표시용) */
export function diffEntries(a: readonly IntegrityEntry[], b: readonly IntegrityEntry[]): string[] {
  const before = new Map(a.map((e) => [e.path, sig(e)]));
  const out = new Set<string>();
  for (const e of b) if (before.get(e.path) !== sig(e)) out.add(e.path);
  const now = new Set(b.map((e) => e.path));
  for (const p of before.keys()) if (!now.has(p)) out.add(p);
  return [...out].sort();
}
