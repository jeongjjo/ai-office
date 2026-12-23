/**
 * 원본 적용 사전 판정 (쓰기 없음). 규칙 번호는 implementation-mode §5 표 (1번 상태·해시 판정은 SessionManager).
 * W = 지금 원본, B = 기준 스냅샷(baseline/), C = 후보 사본. 비교는 변경 파일만 한다(baselineHash는 .git까지 들어가 쓰지 않음).
 */
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Change } from "./changes.ts";
import { commRelOf, excludedReason, hashFile, type EntryKind } from "./manifest.ts";

export type Side = NonNullable<Change["before"]>;
/** skip = 처음부터 W=C (쓰지 않고, 되돌리기에서도 건드리지 않는다) */
export type ApplyOp = "write" | "delete" | "mkdir" | "rmdir" | "skip";
export interface ApplyAction { path: string; op: ApplyOp; before?: Side; after?: Side }
export interface Conflict { path: string; reason: string }

export class ApplyConflictError extends Error {
  constructor(readonly conflicts: Conflict[]) {
    super(`적용할 수 없습니다 (${conflicts.length}건): ${conflicts.slice(0, 5).map((c) => (c.path ? `${c.path} — ${c.reason}` : c.reason)).join("; ")}`);
  }
}

export interface ApplyInput {
  source: string; // W: meta.execution.projectDir (세션 시작 때 고른 원본 실경로)
  baseline: string; // B
  workspace: string; // C
  changes: readonly Change[];
  excluded: readonly { path: string }[]; // 승인 당시 제외 경로 (plan_ready.excluded)
  commRepo?: string;
}

/** 경로 비교 키: APFS는 대소문자·유니코드 정규화를 무시한다 */
export const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** 같은 폴더의 임시 파일 (rename이 원자적이게). 중단되면 남을 수 있어 되돌리기가 지운다 */
export const tmpPathOf = (abs: string) => join(dirname(abs), `.${basename(abs)}.comm-apply`);

type Now = { kind: EntryKind; hash: string; mode: number } | null; // null = 없음

/** 지금 상태 (링크를 따라가지 않음, 해시는 파일만) */
export function stateOf(abs: string): Now {
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
  const mode = st.mode & 0o7777;
  if (st.isSymbolicLink()) return { kind: "link", hash: "", mode };
  if (st.isDirectory()) return { kind: "dir", hash: "", mode };
  if (st.isFile()) {
    const h = hashFile(abs);
    return { kind: "file", hash: h.hash, mode: h.mode };
  }
  return { kind: "other", hash: "", mode };
}

/** 부재·종류·내용·mode가 같은지 */
export const same = (now: Now, side?: Side) => (now ? !!side && now.kind === side.kind && now.mode === side.mode && now.hash === side.hash : !side);

/** 규칙 5: 상위 구성요소가 링크·파일이면 그 아래 쓰기가 원본 밖으로 간다 */
export function parentProblem(source: string, path: string): string | undefined {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const s = stateOf(join(source, ...parts.slice(0, i)));
    if (!s) return undefined; // 없는 폴더: 아래도 없다
    if (s.kind !== "dir") return `상위 경로가 ${s.kind === "link" ? "링크" : "폴더가 아님"}: ${parts.slice(0, i).join("/")}`;
  }
  return undefined;
}

const parentsOf = (path: string) => path.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"));

/** 규칙 4 + 변경 종류 → 작업. 문자열이면 거부 사유 */
function opOf(c: Change, hasChild: boolean): ApplyOp | string {
  const { before, after } = c;
  if (before && after && before.kind !== after.kind) return "파일↔폴더 종류 변경";
  if (after && after.mode & ~0o777) return `특수 권한 비트 (${after.mode.toString(8)})`;
  if (after?.kind === "dir") {
    if (before) return `폴더 권한 변경 (${before.mode.toString(8)} → ${after.mode.toString(8)})`;
    if (!hasChild) return "빈 폴더 생김";
    if ((after.mode & 0o300) !== 0o300) return `소유자가 쓸 수 없는 새 폴더 (${after.mode.toString(8)})`;
    return "mkdir";
  }
  if (before?.kind === "dir" && !after) return hasChild ? "rmdir" : "빈 폴더 없어짐";
  if (after?.kind === "file") return "write";
  if (before?.kind === "file" && !after) return "delete";
  return "지원하지 않는 종류";
}

/** 실행 순서: 만들기·쓰기는 부모부터, 지우기는 자식부터 */
const order = (actions: ApplyAction[]) => {
  const removal = (a: ApplyAction) => a.op === "delete" || a.op === "rmdir";
  const byPath = (x: ApplyAction, y: ApplyAction) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0);
  return [...actions.filter((a) => !removal(a)).sort(byPath), ...actions.filter(removal).sort(byPath).reverse()];
};

/** 규칙 2~6 판정. 하나라도 걸리면 conflicts가 비어 있지 않다 (호출자가 아무것도 쓰지 않는다) */
export function checkApply(input: ApplyInput): { actions: ApplyAction[]; conflicts: Conflict[] } {
  const { source, baseline, changes } = input;
  const conflicts: Conflict[] = [];
  const add = (path: string, reason: string) => void conflicts.push({ path, reason });
  let real: string | undefined;
  try { real = realpathSync(source); } catch { /* 아래에서 거부 */ }
  if (real !== source) return { actions: [], conflicts: [{ path: "", reason: `원본 폴더가 없거나 링크로 바뀌었다: ${source}` }] };
  const commRel = commRelOf(source, input.commRepo);
  const commFold = commRel === undefined ? undefined : fold(commRel);
  const excluded = input.excluded.map((e) => fold(e.path));
  const hasChild = new Set(changes.flatMap((c) => parentsOf(c.path)));
  const seen = new Map<string, string>();
  const listings = new Map<string, string[] | null>();
  const list = (dir: string) => {
    if (!listings.has(dir)) {
      let names: string[] | null = null;
      try { names = readdirSync(join(source, dir)); } catch { /* 없음 */ }
      listings.set(dir, names);
    }
    return listings.get(dir)!;
  };
  const actions: ApplyAction[] = [];
  for (const c of changes) {
    const p = c.path;
    const parts = p.split("/");
    const before = actions.length + conflicts.length;
    if (!p || p.startsWith("/") || parts.some((x) => x === "" || x === "." || x === "..")) { add(p, "루트 밖 경로"); continue; }
    const key = fold(p);
    const other = seen.get(key);
    if (other !== undefined) add(p, `같은 파일을 가리키는 변경이 여럿 (${other})`);
    seen.set(key, p);
    // 2: 원본 .env를 지운 뒤 구현자가 새로 만들면 W·B 모두 부재라 6을 통과한다
    if (excluded.some((e) => key === e || key.startsWith(`${e}/`))) add(p, "승인 당시 제외된 경로");
    // 3: 새 경로와 그 상위 구성요소 (새 .claude/settings.json이 원본에서 훅을 실행하지 않게)
    if (!c.before) {
      const fp = key.split("/");
      for (let i = 0; i < fp.length; i++) {
        const reason = excludedReason({ path: fp.slice(0, i + 1).join("/"), kind: i < fp.length - 1 ? "dir" : c.after!.kind }, commFold);
        if (reason) { add(p, `복사 제외 규칙에 해당 (${reason})`); break; }
      }
    }
    if (parts.some((x) => fold(x) === ".git")) add(p, ".git 안 경로");
    const op = opOf(c, hasChild.has(p));
    if (!["write", "delete", "mkdir", "rmdir"].includes(op)) add(p, op);
    const parent = parentProblem(source, p);
    if (parent) add(p, parent);
    // 5: 원본에 대소문자·정규화만 다른 이름이 있으면 다른 파일을 덮어쓴다
    for (let i = 0; i < parts.length; i++) {
      const names = list(parts.slice(0, i).join("/"));
      if (!names) break;
      const alias = names.find((n) => n !== parts[i] && fold(n) === fold(parts[i]!));
      if (alias) { add(p, `원본에 대소문자만 다른 경로가 있음 (${[...parts.slice(0, i), alias].join("/")})`); break; }
      if (!names.includes(parts[i]!)) break;
    }
    if (actions.length + conflicts.length !== before) continue; // 이미 거부: 6은 보지 않는다
    // 6: W/B/C 비교
    const abs = join(source, p);
    let now: Now;
    try { now = stateOf(abs); } catch (e) { add(p, `원본을 읽지 못함 (${(e as Error).message})`); continue; }
    if (same(now, c.after)) { actions.push({ path: p, op: "skip", ...(c.before ? { before: c.before } : {}), ...(c.after ? { after: c.after } : {}) }); continue; }
    if (!same(now, c.before)) { add(p, "승인 이후 원본이 바뀌었다 (기준·후보 어느 쪽과도 다름)"); continue; }
    // 되돌리기 자료: 쓰기 전 기준 스냅샷이 B와 같아야 한다
    if (c.before?.kind === "file" && !same(stateOf(join(baseline, p)), c.before)) { add(p, "기준 스냅샷이 손상됐다 (되돌릴 수 없음)"); continue; }
    if (op === "write" && stateOf(tmpPathOf(abs))) { add(p, `임시 파일 이름이 이미 있음 (${basename(tmpPathOf(abs))})`); continue; }
    actions.push({ path: p, op: op as ApplyOp, ...(c.before ? { before: c.before } : {}), ...(c.after ? { after: c.after } : {}) });
  }
  return { actions: order(actions), conflicts };
}
