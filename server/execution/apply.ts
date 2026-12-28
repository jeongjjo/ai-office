/**
 * 원본 적용·되돌리기 (P3 PR1). 판정은 applyCheck.ts, 여기는 쓰기와 journal.
 * - journal(`runs/<id>/apply-journal.json`)은 파일을 쓰기 전에 남긴다. 진행 상태는 journal이 아니라 실제 해시로 판정한다
 *   (그래서 파일별 완료 표시는 journal에 쓰지 않는다).
 * - 예외를 잡아 정리하지 않는다: 중간 예외 = 강제 종료와 같은 상태가 남고, 되돌리기가 그 상태에서 복구한다.
 * - 별도 백업 없이 baseline/을 쓴다(W=B일 때만 쓰므로 내용이 같다). 복원 직전에 다시 확인하고 다르면 복원하지 않는다.
 * - 받아들인 한계: 재검사와 rename 사이에 사용자가 파일을 바꾸면 덮어쓴다.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, chmodSync, openSync, fchmodSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { checkApply, parentProblem, same, stateOf, tmpPathOf, ApplyConflictError, type ApplyAction, type ApplyInput, type Conflict, type Side } from "./applyCheck.ts";
import { sha256 } from "./manifest.ts";
import { readRunJson } from "./storage.ts";

export type JournalState = "started" | "done" | "reverting" | "reverted";
export interface Journal { version: 1; candidate: string; changesHash: string; state: JournalState; startedAt: string; files: ApplyAction[] }
/** 테스트용 중단 지점 (throw = 그 자리에서 강제 종료) */
export type ApplyStep = "before-write" | "after-temp" | "after-rename";
type OnStep = (step: ApplyStep, path: string) => void;

/** 쓰는 중 멈춤: 원본이 일부만 바뀌었을 수 있다 → 되돌리기 안내 (HTTP 500 + path) */
export class ApplyStoppedError extends Error {
  constructor(readonly path: string, why: string) {
    super(`적용을 멈췄습니다 (${path}: ${why}) — 원본 일부가 바뀌었을 수 있으니 되돌리기로 복구하세요`);
  }
}
/** 적용·되돌리기 순서가 맞지 않음 (HTTP 409) */
export class ApplyStateError extends Error {}

const STATES: JournalState[] = ["started", "done", "reverting", "reverted"];
const isJournal = (v: unknown) => {
  const j = v as Partial<Journal> | null;
  return typeof j === "object" && j !== null && j.version === 1 && STATES.includes(j.state!) && Array.isArray(j.files) &&
    j.files.every((f) => typeof f?.path === "string" && typeof f.op === "string");
};

export function readJournal(file: string): Journal | null {
  try { lstatSync(file); } catch { return null; }
  return readRunJson<Journal>(file, isJournal);
}

function writeJournal(file: string, j: Journal) {
  writeFileSync(`${file}.tmp`, JSON.stringify(j));
  renameSync(`${file}.tmp`, file);
}

/** 링크를 따라가지 않고 읽고, 기록된 해시와 같은지 확인한 내용 */
function readVerified(abs: string, side: Side): Buffer {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`일반 파일이 아님: ${abs}`);
    const buf = readFileSync(fd);
    if (sha256(buf) !== side.hash) throw new Error(`내용이 기록과 다름: ${abs}`);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** 같은 폴더 임시 파일에 쓰고 rename */
function putFile(abs: string, buf: Buffer, mode: number, path: string, onStep?: OnStep) {
  const tmp = tmpPathOf(abs);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, buf);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
  onStep?.("after-temp", path);
  renameSync(tmp, abs);
  onStep?.("after-rename", path);
}

const isWrite = (a: ApplyAction) => a.op !== "skip";

/** 판정 → journal → 파일마다 재판정(규칙 7) 후 쓰기 → 전체 확인 → done. 사전 충돌이면 ApplyConflictError (쓰기 0회) */
export function applyCandidate(input: ApplyInput & { journal: string; candidate: string; changesHash: string; onStep?: OnStep }): { applied: number; skipped: number } {
  const { actions, conflicts } = checkApply(input);
  if (conflicts.length) throw new ApplyConflictError(conflicts);
  const journal: Journal = { version: 1, candidate: input.candidate, changesHash: input.changesHash, state: "started", startedAt: new Date().toISOString(), files: actions };
  writeJournal(input.journal, journal);
  for (const a of actions.filter(isWrite)) {
    const abs = join(input.source, a.path);
    input.onStep?.("before-write", a.path);
    const why = parentProblem(input.source, a.path) ?? (same(stateOf(abs), a.before) ? undefined : "판정 뒤 원본이 바뀜");
    if (why) throw new ApplyStoppedError(a.path, why);
    if (a.op === "write") putFile(abs, readVerified(join(input.workspace, a.path), a.after!), a.after!.mode, a.path, input.onStep);
    else if (a.op === "delete") unlinkSync(abs);
    else if (a.op === "rmdir") rmdirSync(abs);
    else (mkdirSync(abs), chmodSync(abs, a.after!.mode)); // 판정에서 소유자 쓰기 가능한 모드만 통과
  }
  const bad = actions.filter((a) => isWrite(a) && !same(stateOf(join(input.source, a.path)), a.after));
  if (bad.length) throw new ApplyStoppedError(bad[0]!.path, `적용 뒤 확인 실패 ${bad.length}개`);
  writeJournal(input.journal, { ...journal, state: "done" });
  const applied = actions.filter(isWrite).length;
  return { applied, skipped: actions.length - applied };
}

export interface RevertResult { restored: number; kept: Conflict[]; baselineTampered: string[] }

/**
 * 이번에 쓴 파일 중 아직 C인 것만 B로 되돌린다. 처음부터 W=C(skip)·그 뒤 바뀐 파일은 그대로 둔다.
 * 다시 실행해도 결과가 같다 (이미 B면 건너뜀) → 되돌리기 중 종료돼도 다시 되돌리면 된다.
 */
export function revertApply(input: { source: string; baseline: string; journal: string; onStep?: OnStep }): RevertResult {
  const j = readJournal(input.journal);
  if (!j) throw new ApplyStateError("적용 기록이 없습니다");
  if (j.state === "reverted") throw new ApplyStateError("이미 되돌렸습니다");
  // 원본 루트가 링크로 바뀌었으면 parentProblem이 못 본다 → 다른 폴더에 쓰거나 지우지 않게 시작 전에 거부 (journal도 그대로)
  let real: string | undefined;
  try { real = realpathSync(input.source); } catch { /* 아래에서 거부 */ }
  if (real !== input.source) throw new ApplyConflictError([{ path: "", reason: `원본 폴더가 없거나 링크로 바뀌었다: ${input.source}` }]);
  writeJournal(input.journal, { ...j, state: "reverting" });
  const kept: Conflict[] = [];
  const baselineTampered: string[] = [];
  let restored = 0;
  for (const a of [...j.files].reverse().filter(isWrite)) {
    const abs = join(input.source, a.path);
    // 상위 경로부터: 링크로 바뀐 폴더 아래에서는 임시 파일 정리도 하지 않는다 (링크 대상의 파일을 지우지 않게)
    const parent = parentProblem(input.source, a.path);
    if (parent) { kept.push({ path: a.path, reason: parent }); continue; }
    const tmp = cleanTmp(abs, a);
    if (tmp) { kept.push({ path: a.path, reason: tmp }); continue; }
    const now = stateOf(abs);
    if (same(now, a.before)) continue;
    if (!same(now, a.after)) { kept.push({ path: a.path, reason: "적용 뒤 바뀌어 그대로 둠" }); continue; }
    input.onStep?.("before-write", a.path);
    if (a.before?.kind === "file") {
      const b = join(input.baseline, a.path);
      if (!same(stateOf(b), a.before)) { baselineTampered.push(a.path); continue; }
      putFile(abs, readVerified(b, a.before), a.before.mode, a.path, input.onStep);
    } else if (a.op === "write") {
      unlinkSync(abs); // 새로 만든 파일
    } else if (a.op === "mkdir") {
      try { rmdirSync(abs); } catch (e) { kept.push({ path: a.path, reason: `폴더를 지우지 못함 (${(e as NodeJS.ErrnoException).code})` }); continue; }
    } else {
      mkdirSync(abs);
      chmodSync(abs, a.before!.mode);
    }
    restored++;
  }
  writeJournal(input.journal, { ...j, state: "reverted" });
  return { restored, kept, baselineTampered };
}

/**
 * 중단된 쓰기(적용 = 후보 내용, 복원 = 기준 내용)가 남긴 임시 파일을 지운다. 적용 전 판정이 그 이름이 없음을 확인했으므로
 * 내용이 둘 중 하나와 같을 때만 이 작업의 것으로 본다(모드는 fchmod 전에 멈췄을 수 있어 비교하지 않음). 아니면 사유를 돌려주고 둔다.
 */
function cleanTmp(abs: string, a: ApplyAction): string | undefined {
  const tmp = tmpPathOf(abs);
  const s = stateOf(tmp);
  if (!s) return undefined;
  const ours = s.kind === "file" && [a.after, a.before].some((side) => side?.kind === "file" && side.hash === s.hash);
  if (!ours) return `임시 파일 이름(${basename(tmp)})에 다른 내용이 있어 그대로 둠`;
  unlinkSync(tmp);
  return undefined;
}

export interface ApplyStateView { state: JournalState; candidate: string; startedAt: string; files: { path: string; now: "applied" | "base" | "changed" | "unknown" }[] }

/** 재시작 뒤 표시용: journal이 아니라 실제 해시로 파일마다 판정 (자동 복원 없음) */
export function readApplyState(journal: string, source: string): ApplyStateView | undefined {
  const j = readJournal(journal);
  if (!j) return undefined;
  return {
    state: j.state,
    candidate: j.candidate,
    startedAt: j.startedAt, // 되돌리기 요청이 이 적용 기록을 가리키는 표식
    files: j.files.filter(isWrite).map((a) => {
      try {
        const s = stateOf(join(source, a.path));
        return { path: a.path, now: same(s, a.after) ? "applied" : same(s, a.before) ? "base" : "changed" };
      } catch {
        return { path: a.path, now: "unknown" };
      }
    }),
  };
}
