/**
 * 작업 사본 준비. VerifiedWorkspace는 prepareWorkspace와 prepareFixWorkspace(수정 1회 b 사본)만 만든다(등록 WeakSet으로 확인, 위조·복제 객체는 통과 못 함).
 * 순서: planHash 확인 → 저장 루트 겹침 재검사 → 복사 → 소유 표시 → 스냅샷 → 사본·스냅샷을 copyHash와 대조 → 원본을 baselineHash와 대조.
 * 하나라도 어긋나면 이번에 만든 사본·스냅샷을 지우고 예외.
 */
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { planHashOf, type Approval } from "./approval.ts";
import { rescanChanges } from "./changes.ts";
import { diffEntries, hashEntries, scanSource, scanTree, StaleApprovalError, WORKSPACE_MARKER, type Entry, type Excluded, type IntegrityEntry } from "./manifest.ts";
import { executionPaths, isIntegrityList, readRunJson, resolveStorageRoot } from "./storage.ts";

export interface VerifiedWorkspace {
  readonly id: string;
  readonly candidate: string;
  readonly dir: string; // 사본 실경로
  readonly snapshotDir: string; // 기준 스냅샷 (diff의 변경 전 내용)
  readonly source: string; // 원본 실경로
  readonly root: string; // 외부 저장 루트
  readonly approval: Readonly<Approval>;
}

const VERIFIED = new WeakSet<object>();
export const isVerifiedWorkspace = (x: unknown): x is VerifiedWorkspace => typeof x === "object" && x !== null && VERIFIED.has(x);

/** 소유 표시 내용 (정리·정책 검사가 이 표시가 있는 사본만 다룬다) */
export interface WorkspaceMarker { id: string; candidate: string; createdAt: string }

/** entries를 src → dst로 복사한다(dst는 있어야 함). links: 링크를 대상 문자열 그대로 보존(테스트 사본의 node_modules, 대상 검사는 호출자) */
export function copyTree(src: string, dst: string, entries: readonly Entry[], opts: { links?: boolean } = {}) {
  const dirs: Entry[] = [];
  for (const e of entries) {
    const to = join(dst, e.path);
    if (e.kind === "dir") {
      mkdirSync(to);
      dirs.push(e);
    } else if (e.kind === "file") {
      // FICLONE: APFS면 clonefile(copy-on-write), 안 되면 일반 복사. 원본이 그새 링크로 바뀌면 따라가지만 뒤의 해시 대조에서 걸린다
      copyFileSync(join(src, e.path), to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      chmodSync(to, e.mode);
    } else if (e.kind === "link" && opts.links) {
      symlinkSync(e.target!, to);
    } else {
      throw new Error(`복사 대상이 될 수 없는 종류: ${e.path} (${e.kind})`);
    }
  }
  // 쓰기 권한 없는 폴더 모드는 안을 다 채운 뒤에 적용한다
  for (const d of dirs.reverse()) chmodSync(join(dst, d.path), d.mode);
}

function verifyCopy(dir: string, approval: Approval, what: string) {
  const entries = scanTree(dir).filter((e) => e.path !== WORKSPACE_MARKER);
  if (hashEntries(entries) !== approval.copyHash) {
    throw new StaleApprovalError(`${what}이 승인된 원본과 다르다`, diffEntries(approval.copyEntries, entries));
  }
}

export function prepareWorkspace(approval: Approval, plan: string, root: string, candidate = "a"): VerifiedWorkspace {
  if (planHashOf(plan) !== approval.planHash) throw new StaleApprovalError("승인된 계획과 다르다");
  const storage = resolveStorageRoot({ root }, approval.source);
  const paths = executionPaths(storage, approval.id);
  const dir = paths.workspace(candidate);
  const snap = paths.baseline;
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir); // 이미 있으면 EEXIST: 남의 사본을 재사용하지 않는다
  const ownSnap = !existsSync(snap); // 같은 실행의 다른 후보가 만든 스냅샷은 검증만 한다
  try {
    // 소유 표시를 복사 전에: 복사 중 서버가 죽어도 남은 사본을 폐기·삭제가 지울 수 있다
    const marker: WorkspaceMarker = { id: approval.id, candidate, createdAt: new Date().toISOString() };
    writeFileSync(join(dir, WORKSPACE_MARKER), JSON.stringify(marker), { flag: "wx" });
    copyTree(approval.source, dir, approval.copyEntries);
    if (ownSnap) {
      mkdirSync(dirname(snap), { recursive: true });
      mkdirSync(snap);
      copyTree(approval.source, snap, approval.copyEntries);
    }
    verifyCopy(dir, approval, "사본");
    verifyCopy(snap, approval, "스냅샷");
    // 복사 중 원본 변경(제외 파일 포함)도 무효: 사본이 맞아도 원본 전체가 승인 때와 같아야 한다
    const now = scanSource(approval.source);
    if (now.baselineHash !== approval.baselineHash) {
      throw new StaleApprovalError("승인 이후 원본이 바뀌었다", diffEntries(approval.integrityEntries, now.integrityEntries));
    }
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    if (ownSnap) rmSync(snap, { recursive: true, force: true });
    throw e;
  }
  const ws: VerifiedWorkspace = Object.freeze({
    id: approval.id, candidate, dir: realpathSync(dir), snapshotDir: realpathSync(snap), source: approval.source, root: storage,
    approval: Object.freeze({ ...approval }),
  });
  VERIFIED.add(ws);
  return ws;
}

/**
 * 수정 후보 사본(P3 PR3): 고정된 a를 검증한 뒤 b로 복사한다. 원본 W는 보지 않는다(바뀌었으면 sourceWarning만, 사용자 결정 2).
 * a의 재스캔 changesHash가 changes_ready 값과 같아야 한다(기준 스냅샷 변조도 여기서 걸린다). 실패하면 이번에 만든 b만 지운다.
 */
export function prepareFixWorkspace(a: {
  root: string; id: string; source: string; from: "a"; to: "b";
  fromChangesHash: string; // changes_ready{candidate:"a"}.changesHash
  ready: { planHash: string; baselineHash: string; excluded: Excluded[] }; // plan_ready
  plan: string; approvedAt: string;
}): VerifiedWorkspace {
  if (planHashOf(a.plan) !== a.ready.planHash) throw new StaleApprovalError("승인된 계획과 다르다");
  const storage = resolveStorageRoot({ root: a.root }, a.source);
  const paths = executionPaths(storage, a.id);
  const from = paths.workspace(a.from);
  const dir = paths.workspace(a.to);
  const snap = paths.baseline;
  const check = (d: string, what: string) => {
    if (rescanChanges(snap, d).changesHash !== a.fromChangesHash) throw new StaleApprovalError(`${what}가 고정 이후 바뀌었다`);
  };
  check(from, `후보 ${a.from}`);
  mkdirSync(dir); // 이미 있으면 EEXIST: 재사용하지 않고 남의 b도 지우지 않는다
  let approval: Approval;
  try {
    // 소유 표시를 복사 전에: 복사 중 서버가 죽어도 남은 b를 폐기·삭제가 지울 수 있다(표시 없으면 영영 못 지움)
    const marker: WorkspaceMarker = { id: a.id, candidate: a.to, createdAt: new Date().toISOString() };
    writeFileSync(join(dir, WORKSPACE_MARKER), JSON.stringify(marker), { flag: "wx" });
    copyTree(from, dir, scanTree(from).filter((e) => e.path !== WORKSPACE_MARKER));
    check(dir, `후보 ${a.to} 사본`);
    // 승인 때 copyHash는 기록에 없어 지금 기준 스냅샷으로 다시 계산한다(기준 변조는 diff를 바꿀 때만 잡힌다)
    const copyEntries = scanTree(snap);
    approval = {
      id: a.id, source: a.source, planHash: a.ready.planHash, baselineHash: a.ready.baselineHash, copyHash: hashEntries(copyEntries), copyEntries,
      integrityEntries: readRunJson<IntegrityEntry[]>(paths.integrity, isIntegrityList), excluded: a.ready.excluded, approvedAt: a.approvedAt,
    };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const ws: VerifiedWorkspace = Object.freeze({
    id: a.id, candidate: a.to, dir: realpathSync(dir), snapshotDir: realpathSync(snap), source: a.source, root: storage, approval: Object.freeze(approval),
  });
  VERIFIED.add(ws);
  return ws;
}

/** 소유 표시가 없거나 이 실행의 것이 아니어서 지우지 않았다 (자동 반복 삭제 없음: 사용자에게 경로·이유를 보인다) */
export class WorkspaceOwnershipError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`작업 사본을 지우지 않았다 (${reason}): ${path}`);
  }
}

/**
 * 작업 사본 삭제(폐기·세션 삭제). 링크가 아닌 폴더이고 소유 표시 id·candidate가 맞을 때만 지운다.
 * 없으면 false (고정 전 실패 등). root는 세션 meta.execution.root (외부 저장 루트).
 */
export function removeWorkspace(root: string, id: string, candidate = "a"): boolean {
  return removeWorkspaces(root, id, [candidate]) > 0;
}

/** 여러 후보를 지운다. 모든 후보의 소유 표시를 먼저 확인한 뒤 지운다: 한 후보가 틀려 멈출 때 다른 후보(정상 a)만 사라지지 않게. 지운 개수 */
export function removeWorkspaces(root: string, id: string, candidates: readonly string[]): number {
  const dirs = candidates.flatMap((c) => { const d = ownedWorkspace(root, id, c); return d ? [d] : []; });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  if (dirs.length) try { rmdirSync(dirname(dirs[0])); } catch { /* 다른 후보가 남았거나 이미 없음 */ }
  return dirs.length;
}

/** 지워도 되는 사본 경로. 없으면 null, 소유가 안 맞으면 WorkspaceOwnershipError */
function ownedWorkspace(root: string, id: string, candidate: string): string | null {
  const dir = executionPaths(root, id).workspace(candidate);
  let isDir: boolean;
  try {
    isDir = lstatSync(dir).isDirectory();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (!isDir) throw new WorkspaceOwnershipError(dir, "링크이거나 폴더가 아님");
  const markerPath = join(dir, WORKSPACE_MARKER);
  let marker: Partial<WorkspaceMarker>;
  try {
    if (!lstatSync(markerPath).isFile()) throw new Error("일반 파일 아님");
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch (e) {
    throw new WorkspaceOwnershipError(dir, `소유 표시 없음: ${(e as Error).message}`);
  }
  if (marker.id !== id || marker.candidate !== candidate) throw new WorkspaceOwnershipError(dir, "소유 표시가 이 실행의 것이 아님");
  return dir;
}
