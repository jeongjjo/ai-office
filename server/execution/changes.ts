/**
 * 후보 고정: 사본을 다시 스캔해 승인용 변경 목록(changesHash)과 표시용 diff·적용용 patch를 만든다.
 * - 복사 제외 규칙을 적용하지 않는다: 구현자가 만든 .env·node_modules도 변경으로 보인다(소유 표시만 뺌).
 * - 링크·특수 파일은 새로 생긴 것이므로(복사 대상엔 없음) 거부한다.
 * - changesHash는 목록(경로·종류·내용 해시·모드) 해시다. 표시용 diff 해시가 아니다(같은 크기 다른 바이너리도 구분).
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isUtf8 } from "node:buffer";
import { join } from "node:path";
import { diffEntries, scanSource, scanTree, sha256, WORKSPACE_MARKER, type Entry, type EntryKind } from "./manifest.ts";
import { isVerifiedWorkspace, type VerifiedWorkspace } from "./workspace.ts";

type Side = { kind: EntryKind; hash: string; mode: number; size: number };
export interface Change { path: string; type: "added" | "modified" | "deleted"; before?: Side; after?: Side }
/** changes.patch에 넣지 못한 변경 */
export interface PatchSkipped { path: string; reason: string }

export interface FrozenCandidate {
  readonly ws: VerifiedWorkspace;
  readonly changesHash: string;
  readonly changes: readonly Change[];
  readonly patch: string; // git apply용 (changes.patch). 변경이 없거나 모두 제외되면 ""
  readonly patchSkipped: readonly PatchSkipped[];
  readonly diff: string; // 화면·검토 프롬프트용 (한글 안내가 섞여 있어 적용할 수 없다)
  readonly files: readonly { path: string; type: Change["type"]; diff: string; omitted?: true }[]; // omitted: 크기 한도로 내용 diff를 생략 (검토자가 수정 전 내용을 볼 수 없다) // 화면용 파일별 diff (changes와 같은 순서)
}

export class CandidateRejectedError extends Error {
  constructor(message: string, readonly paths: string[]) {
    super(`${message}: ${paths.join(", ")}`);
  }
}

const FROZEN = new WeakSet<object>();
export const isFrozenCandidate = (x: unknown): x is FrozenCandidate => typeof x === "object" && x !== null && FROZEN.has(x);

const side = (e: Entry): Side => ({ kind: e.kind, hash: e.hash, mode: e.mode, size: e.size });

export function freezeCandidate(ws: VerifiedWorkspace): FrozenCandidate {
  if (!isVerifiedWorkspace(ws)) throw new Error("검증된 작업 사본이 아니다");
  const now = scanTree(ws.dir).filter((e) => e.path !== WORKSPACE_MARKER);
  const bad = now.filter((e) => e.kind === "link" || e.kind === "other").map((e) => e.path);
  if (bad.length) throw new CandidateRejectedError("후보에 링크·특수 파일이 생겼다(초기 버전은 거부)", bad);
  const { changes, changesHash } = computeChanges(ws.approval.copyEntries, now);
  let total = 0;
  const diffs: FileDiff[] = [];
  const files = changes.map((c) => {
    // 누적 한도를 넘은 뒤엔 읽지 않는다 (changes.json·화면·메모리 크기를 묶는다)
    const d: FileDiff = total > MAX_TOTAL_DIFF_BYTES ? { lines: [`=== ${c.path}`, "diff 생략: 전체 diff 한도 초과"], hunks: [], omitted: true } : fileDiff(ws, c);
    diffs.push(d);
    const diff = d.lines.join("\n");
    total += diff.length;
    return { path: c.path, type: c.type, diff, ...(d.omitted ? { omitted: true as const } : {}) };
  });
  const { patch, patchSkipped } = buildPatch(ws, changes, diffs);
  const frozen: FrozenCandidate = Object.freeze({
    ws, changesHash, changes: Object.freeze(changes), diff: files.map((f) => f.diff).join("\n"), files: Object.freeze(files), patch, patchSkipped: Object.freeze(patchSkipped),
  });
  FROZEN.add(frozen);
  return frozen;
}

/** 기준 목록과 지금 목록의 변경 목록·changesHash (freezeCandidate와 재스캔 표시가 같은 계산을 쓴다) */
function computeChanges(baseEntries: readonly Entry[], now: readonly Entry[]): { changes: Change[]; changesHash: string } {
  const base = new Map(baseEntries.map((e) => [e.path, e]));
  const changes: Change[] = [];
  for (const e of now) {
    const b = base.get(e.path);
    if (!b) changes.push({ path: e.path, type: "added", after: side(e) });
    else if (b.kind !== e.kind || b.hash !== e.hash || b.mode !== e.mode) changes.push({ path: e.path, type: "modified", before: side(b), after: side(e) });
    base.delete(e.path);
  }
  for (const b of base.values()) changes.push({ path: b.path, type: "deleted", before: side(b) });
  changes.sort((a, b) => (a.path < b.path ? -1 : 1));
  const hashed = changes.map((c) => [c.path, c.type, c.before && [c.before.kind, c.before.hash, c.before.mode], c.after && [c.after.kind, c.after.hash, c.after.mode]]);
  return { changes, changesHash: sha256(JSON.stringify(hashed)) };
}

/**
 * 표시용 재스캔 해시: 기준 스냅샷과 사본을 다시 스캔해 freezeCandidate와 같은 방식으로 계산한다.
 * 서버 재시작 뒤에도 쓸 수 있다(정책 관문이 아님: 변조 경고·리뷰 무효 표시용). 링크가 생겼어도 거부하지 않고 해시에 넣는다.
 */
export function rescanChangesHash(snapshotDir: string, workspaceDir: string): string {
  return rescanChanges(snapshotDir, workspaceDir).changesHash;
}

/** 재스캔한 변경 목록과 해시. 원본 적용은 저장된 changes.json이 아니라 이 목록을 쓴다(기록 파일 변조로 목록만 바꾸지 못하게) */
export function rescanChanges(snapshotDir: string, workspaceDir: string): { changes: Change[]; changesHash: string } {
  const now = scanTree(workspaceDir).filter((e) => e.path !== WORKSPACE_MARKER);
  return computeChanges(scanTree(snapshotDir), now);
}

/** 고정 후 원본이 바뀌었으면 경고 문구 (P2는 원본에 쓰지 않으므로 경고만, 적용 직전 판정은 P3) */
export function sourceWarning(ws: VerifiedWorkspace): string | undefined {
  const now = scanSource(ws.source);
  if (now.baselineHash === ws.approval.baselineHash) return undefined;
  const paths = diffEntries(ws.approval.integrityEntries, now.integrityEntries);
  return `승인 이후 원본이 바뀌었다 (${paths.length}개): ${paths.slice(0, 20).join(", ")}`;
}

// ---- 표시용 diff (순수 TS: git·사용자 diff 설정을 거치지 않는다) ----

function readNoFollow(abs: string): Buffer {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`일반 파일이 아님: ${abs}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** 끝 줄바꿈이 없는 마지막 줄에 붙이는 표식. 줄에는 "\n"이 들어갈 수 없어 본문과 겹치지 않고, 줄 비교에서 다른 줄로 잡힌다 */
const NO_EOL = "\n\\ No newline at end of file";

const textOf = (buf: Buffer): string[] | null => {
  if (buf.includes(0) || !isUtf8(buf)) return null;
  const s = buf.toString("utf8");
  if (!s) return []; // 빈 파일(추가·삭제의 반대쪽)은 줄 0개: [""]로 읽으면 빈 줄 삭제가 diff에 낀다
  const lines = s.split("\n");
  if (s.endsWith("\n")) lines.pop();
  else lines[lines.length - 1] += NO_EOL;
  return lines;
};

type Op = [" " | "-" | "+", string];
// shortcut: 공통 앞뒤를 뺀 가운데에 O(n·m) LCS. 가운데가 이보다 크면 diff를 생략한다 → 큰 파일 diff가 필요해지면 Myers로
const MAX_CELLS = 4_000_000;
/** 파일 하나의 변경 전후 줄 수 합 상한: 통째 추가·삭제는 LCS 칸 수가 0이라 위 한도로 못 거른다 (표시·저장·검토 프롬프트 크기) */
const MAX_DIFF_LINES = 20_000;
/** 파일 하나의 변경 전·후 크기 상한(바이트): 넘으면 내용을 읽지 않는다 (한 줄짜리 큰 JSON·압축 JS·큰 바이너리로 메모리 소진 방지) */
const MAX_DIFF_FILE_BYTES = 1024 * 1024;
/** 후보 전체 diff 누적 상한: 넘으면 나머지 파일은 읽지 않고 생략 */
const MAX_TOTAL_DIFF_BYTES = 5 * 1024 * 1024;

export function lineOps(a: string[], b: string[]): Op[] | null {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const A = a.slice(p, a.length - s);
  const B = b.slice(p, b.length - s);
  const n = A.length;
  const m = B.length;
  if (n * m > MAX_CELLS) return null;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w); // dp[i][j] = A[i..]·B[j..]의 LCS 길이
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i * w + j] = A[i] === B[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
  }
  const ops: Op[] = a.slice(0, p).map((l): Op => [" ", l]);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) (ops.push([" ", A[i]!]), i++, j++);
    else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) ops.push(["-", A[i++]!]);
    else ops.push(["+", B[j++]!]);
  }
  while (i < n) ops.push(["-", A[i++]!]);
  while (j < m) ops.push(["+", B[j++]!]);
  for (const l of a.slice(a.length - s)) ops.push([" ", l]);
  return ops;
}

export function unifiedHunks(ops: Op[], ctx = 3): string[] {
  const pos: [number, number][] = [];
  let ai = 1;
  let bi = 1;
  for (const [t] of ops) {
    pos.push([ai, bi]);
    if (t !== "+") ai++;
    if (t !== "-") bi++;
  }
  const out: string[] = [];
  let k = 0;
  while (k < ops.length) {
    while (k < ops.length && ops[k]![0] === " ") k++;
    if (k >= ops.length) break;
    let last = k;
    for (let q = k; q < ops.length; q++) {
      if (ops[q]![0] === " ") continue;
      if (q - last > 2 * ctx) break;
      last = q;
    }
    const start = Math.max(0, k - ctx);
    const end = Math.min(ops.length, last + ctx + 1);
    const slice = ops.slice(start, end);
    const ac = slice.filter((o) => o[0] !== "+").length;
    const bc = slice.filter((o) => o[0] !== "-").length;
    const [as, bs] = pos[start]!;
    out.push(`@@ -${ac ? as : as - 1},${ac} +${bc ? bs : bs - 1},${bc} @@`);
    for (const o of slice) out.push(o[0] + o[1]); // 인자 펼치기(push(...x))는 수십만 줄이면 RangeError
    k = end;
  }
  return out;
}

/** lines = 화면용(한글 안내 포함), hunks = 화면·patch 공용 줄 비교 결과 */
interface FileDiff { lines: string[]; hunks: string[]; omitted?: true }

function fileDiff(ws: VerifiedWorkspace, c: Change): FileDiff {
  const head = [`--- ${c.before?.kind === "file" ? `a/${c.path}` : "/dev/null"}`, `+++ ${c.after?.kind === "file" ? `b/${c.path}` : "/dev/null"}`];
  const out: string[] = [];
  if (c.before && c.after && c.before.mode !== c.after.mode) out.push(`모드 ${c.before.mode.toString(8)} → ${c.after.mode.toString(8)}`);
  if (c.before?.kind === "dir" || c.after?.kind === "dir") {
    if (c.before?.kind !== c.after?.kind) out.push(c.after?.kind === "dir" ? "폴더 생김" : "폴더 없어짐");
    if (c.before?.kind !== "file" && c.after?.kind !== "file") return { lines: [`=== ${c.path}`, ...out], hunks: [] };
  }
  if (c.before?.kind === "file" && c.after?.kind === "file" && c.before.hash === c.after.hash) return { lines: [`=== ${c.path}`, ...out], hunks: [] };
  const omit = (why: string): FileDiff => ({ lines: [...head, ...out, why], hunks: [], omitted: true });
  const sizes = [c.before?.kind === "file" ? c.before.size : 0, c.after?.kind === "file" ? c.after.size : 0];
  if (Math.max(...sizes) > MAX_DIFF_FILE_BYTES) return omit(`diff 생략: 파일이 큼 (${sizes[0]} → ${sizes[1]} 바이트)`);
  const a = c.before?.kind === "file" ? readNoFollow(join(ws.snapshotDir, c.path)) : Buffer.alloc(0);
  const b = c.after?.kind === "file" ? readNoFollow(join(ws.dir, c.path)) : Buffer.alloc(0);
  const at = textOf(a);
  const bt = textOf(b);
  // 바이너리·한도 초과는 내용을 못 보여 준다 → omitted (검토자가 수정 전 내용을 볼 수 없어 부분 리뷰로 표시)
  if (!at || !bt) return omit(`바이너리 파일 변경됨 (${a.length} → ${b.length} 바이트)`);
  const ops = at.length + bt.length > MAX_DIFF_LINES ? null : lineOps(at, bt);
  if (!ops) return omit(`diff 생략: 너무 큼 (${at.length}줄 → ${bt.length}줄)`);
  const hunks = unifiedHunks(ops);
  return { lines: [...head, ...out, ...hunks], hunks };
}

// ---- 적용용 patch (git apply가 읽는 형식. 표시용 diff와 hunk만 공유한다) ----

const gitMode = (s: Side) => (s.mode & 0o100 ? "100755" : "100644"); // git은 실행 비트만 구분한다
const octal = (mode: number) => mode.toString(8);

/** git 경로 표기: 따옴표·역슬래시·제어 문자가 있으면 C 방식으로 감싼다 (한글은 그대로) */
function gitPath(p: string): string {
  if (!/["\\\x00-\x1f\x7f]/.test(p)) return p;
  return `"${p.replace(/["\\]/g, "\\$&").replace(/[\x00-\x1f\x7f]/g, (ch) => `\\${ch.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;
}

/** 일반 파일 변경 하나의 patch 조각. git으로 표현할 변경이 없으면 "" */
function filePatch(c: Change, hunks: readonly string[]): string {
  const [a, b] = [gitPath(`a/${c.path}`), gitPath(`b/${c.path}`)];
  const ext: string[] = [];
  if (!c.before) ext.push(`new file mode ${gitMode(c.after!)}`);
  else if (!c.after) ext.push(`deleted file mode ${gitMode(c.before)}`);
  else if (gitMode(c.before) !== gitMode(c.after)) ext.push(`old mode ${gitMode(c.before)}`, `new mode ${gitMode(c.after)}`);
  if (!ext.length && !hunks.length) return "";
  const tab = c.path.includes(" ") ? "\t" : ""; // 공백 든 경로의 끝 표시 (git diff와 같음)
  const names = hunks.length ? [`--- ${c.before ? a + tab : "/dev/null"}`, `+++ ${c.after ? b + tab : "/dev/null"}`] : [];
  return [`diff --git ${a} ${b}`, ...ext, ...names, ...hunks].join("\n") + "\n";
}

/** 상위 경로들 ("a/b/c" → ["a", "a/b"]) */
const parentsOf = (path: string): string[] => {
  const parts = path.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
};

/** git apply는 한 항목만 안 맞아도 전체를 거부한다 → 적용할 수 없는 항목은 빼고 이유를 남긴다 */
function buildPatch(ws: VerifiedWorkspace, changes: readonly Change[], diffs: readonly FileDiff[]): { patch: string; patchSkipped: PatchSkipped[] } {
  const source = new Map(ws.approval.integrityEntries.map((e) => [e.path, e.hash])); // 복사 제외 파일까지 포함한 원본
  const kindChanged = new Set(changes.filter((c) => c.before && c.after && c.before.kind !== c.after.kind).map((c) => c.path));
  const hasChild = new Set(changes.flatMap((c) => parentsOf(c.path)));
  const out: string[] = [];
  const patchSkipped: PatchSkipped[] = [];
  changes.forEach((c, i) => {
    const { before, after, path } = c;
    const d = diffs[i]!;
    const parents = parentsOf(path);
    const skip = (reason: string) => void patchSkipped.push({ path, reason });
    if ([path, ...parents].some((p) => kindChanged.has(p))) return skip("파일↔폴더 종류 변경");
    if ((after ?? before)!.kind === "dir") {
      if (before && after) return skip(`폴더 권한 변경 (${octal(before.mode)} → ${octal(after.mode)})`);
      // 하위 변경이 있으면 그 항목이 patch나 이 목록에 나온다
      return hasChild.has(path) ? undefined : skip(after ? "빈 폴더 생김" : "빈 폴더 없어짐");
    }
    if (d.omitted) return skip(d.lines.at(-1)!);
    if (path.split("/").some((p) => p.toLowerCase() === ".git")) return skip("git이 .git 안 경로를 거부함");
    // 상위 경로의 해시가 비어 있지 않으면 폴더가 아니라 파일·링크다
    if (!before && (source.has(path) || parents.some((p) => source.get(p)))) return skip("원본에 있는 복사 제외 파일과 경로가 겹침");
    if (before && after && before.mode !== after.mode && (gitMode(before) === gitMode(after) || (before.mode ^ after.mode) & ~0o111)) {
      skip(`권한 변경 ${octal(before.mode)} → ${octal(after.mode)}은 git이 그대로 표현할 수 없음 (내용 변경은 patch에 있음)`);
    }
    out.push(filePatch(c, d.hunks));
  });
  return { patch: out.join(""), patchSkipped };
}
