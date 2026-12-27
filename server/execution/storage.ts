/**
 * 실행 모드 외부 저장 위치. 실행 기록·작업 사본·기준 스냅샷·실측 결과는 원본·comm 저장소 밖에 둔다:
 * 원본 안에 두면 사본이 원본 해시를 바꾸고, comm 안에 두면 comm이 원본일 때 같은 문제가 생긴다.
 * (토론 기록은 지금처럼 comm `data/`에 둔다. 실행 기록 연결은 PR2)
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_EXEC_ROOT = join(homedir(), "Library", "Application Support", "comm", "execution");
/** comm 저장소 루트 (원본이 comm일 때 data/·workspaces/ 제외, 저장 위치 거부에 쓴다) */
export const COMM_REPO = resolve(import.meta.dirname, "..", "..");

export class StorageRootError extends Error {}

/** base 자신이거나 그 안인지. 문자열 접두사 비교는 `/ref`와 `/ref2`를 헷갈리므로 relative로 본다 */
export function within(base: string, p: string): boolean {
  const r = relative(base, p);
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r));
}

/**
 * 실경로. 없는 경로는 가장 가까운 기존 조상의 realpath에 나머지를 붙인다.
 * 그 구성요소가 끊어진 링크면 대상이 어디인지 알 수 없으므로 거부한다 (나중에 만들면 링크 대상에 생김).
 */
export function realish(p: string): string {
  const rest: string[] = [];
  for (let cur = resolve(p); ; cur = dirname(cur)) {
    try {
      // .native: 대소문자·NFD를 디스크 표기로 맞춘다(JS 구현은 입력 표기를 그대로 둬 프로필 subpath·within이 어긋남)
      return join(realpathSync.native(cur), ...rest);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
      let dangling = false;
      try { dangling = lstatSync(cur).isSymbolicLink(); } catch { /* 없음 */ }
      if (dangling) throw new StorageRootError(`끊어진 링크라 위치를 판정할 수 없다: ${cur}`);
      if (dirname(cur) === cur) throw e;
      rest.unshift(basename(cur));
    }
  }
}

/**
 * 원본(source)에 쓸 저장 루트. 원본과 양방향으로 겹치거나(동일·상위·하위) comm 저장소 안이면 거부한다.
 * 링크·없는 경로는 실경로(realish)로 판정한다.
 */
export function resolveStorageRoot(config: { root?: string; commRepo?: string }, source: string): string {
  const root = realish(config.root ?? process.env.COMM_EXEC_ROOT ?? DEFAULT_EXEC_ROOT);
  const src = realpathSync.native(source);
  const comm = realish(config.commRepo ?? COMM_REPO);
  if (within(src, root) || within(root, src)) throw new StorageRootError(`저장 위치가 원본과 겹친다: ${root} ↔ ${src}`);
  if (within(comm, root)) throw new StorageRootError(`저장 위치가 comm 저장소 안이다: ${root}`);
  return root;
}

const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const safe = (name: string, what: string) => {
  if (!SAFE_NAME.test(name)) throw new StorageRootError(`${what} 이름이 올바르지 않다: ${name}`);
  return name;
};

/** 실행 id·후보 이름별 외부 경로. root는 resolveStorageRoot 결과여야 한다 */
export function executionPaths(root: string, id: string) {
  const run = join(root, "runs", safe(id, "실행"));
  return {
    run,
    integrity: join(run, "integrity.json"), // 원본 전체 무결성 목록 (제외 파일은 경로·해시·모드만)
    baseline: join(run, "baseline"), // 기준 스냅샷 (복사 대상 내용)
    candidate: (c: string) => join(run, "candidates", safe(c, "후보")), // changes.patch·review.md
    workspace: (c: string) => join(root, "workspaces", safe(id, "실행"), safe(c, "후보")),
    applyJournal: join(run, "apply-journal.json"), // 원본 적용 기록 (P3, 쓰기 전에 남긴다)
    probe: join(root, "probe"),
    check: (runId: string) => join(root, "checks", safe(id, "실행"), safe(runId, "테스트 실행")), // 테스트 사본 runDir (P3 PR2a)
  };
}

/** 실행 기록 파일(runs/<id>의 JSON)을 읽지 못함 → HTTP 500 + 파일 이름 (다른 저장 실패와 구분) */
export class RunRecordError extends Error {}

/** integrity.json: 경로·해시가 있는 항목 배열 */
export const isIntegrityList = (v: unknown) =>
  Array.isArray(v) && v.every((e) => typeof e === "object" && e !== null && typeof e.path === "string" && typeof e.hash === "string");

/** 실행 기록 JSON 읽기: 없음·손상·구조 불일치(check 실패)를 파일 이름이 든 RunRecordError로 */
export function readRunJson<T>(file: string, check: (v: unknown) => boolean): T {
  const fail = (why: string) => new RunRecordError(`실행 기록 ${basename(file)}을 읽지 못했습니다 (${why}) — 다시 계획하세요`);
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw fail(e instanceof Error ? e.message : String(e));
  }
  if (!check(v)) throw fail("형식이 맞지 않음");
  return v as T;
}

