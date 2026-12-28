/**
 * 테스트 실행 승인·상태 판정 (P3 PR2b). 쓰기 없음.
 * checkHash = 변경 해시 + 후보 전체 해시 + 의존성 해시 + 격리 정책 버전 + 스크립트 (implementation-mode §6 "PR2 확정").
 * 미테스트 면제는 감지한 스크립트가 모두 "지금 해시"로 통과(정리 성공 포함)하고 기준 변경이 없을 때만이다.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEvent } from "../../types.ts";
import type { Change } from "../changes.ts";
import { candidateHashOf } from "./copy.ts";
import { checkDeps, type DepsResult } from "./deps.ts";
import { CHECK_POLICY_VERSION } from "./profile.ts";

export const CHECK_SCRIPTS = ["typecheck", "test"] as const;
export type CheckScript = (typeof CHECK_SCRIPTS)[number];
export type ChecksEnd = Extract<SessionEvent, { type: "checks_end" }>;
/** 실패로 치는 결과 (중지·중단·실행 불가는 "결과 없음"이라 실패 확인 대상이 아니다) */
const FAILED = new Set(["failed", "timeout", "output_limit", "signaled"]);

/** 격리 정책 차단으로 보이는 실패 출력. 참고 표시일 뿐이다(오류를 삼키는 테스트는 문구가 안 남는다) */
export const policyHintOf = (tail: string): boolean => /\bEPERM\b|operation not permitted/i.test(tail);

export interface ScriptInfo { script: CheckScript; body: string; pre?: string; post?: string; checkHash?: string }

export interface CheckState {
  scripts: ScriptInfo[];
  deps: { ok: true } | { ok: false; reasons: string[] };
  added: string[]; // 새 테스트 파일 (테스트 추가)
  baselineChanged: string[]; // 기준 변경: 통과해도 기준 테스트 통과로 치지 않는다
  latest: Partial<Record<CheckScript, ChecksEnd>>; // 이 변경(changesHash)의 마지막 결과
  untested: boolean; // true = 적용 때 미테스트 확인 필요
  failedChecks: CheckScript[]; // 최신 결과가 실패인 스크립트 (적용 때 별도 확인)
  candidateHash?: string; // 의존성 통과 때만 (사본 준비에 넘긴다)
  depsHash?: string;
}

export const checkHashOf = (p: { changesHash: string; candidateHash: string; depsHash: string; script: string }): string =>
  createHash("sha256").update(JSON.stringify([p.changesHash, p.candidateHash, p.depsHash, CHECK_POLICY_VERSION, p.script])).digest("hex");

/** 후보 루트 package.json의 typecheck·test와 pre·post 훅 */
export function detectScripts(candidateDir: string): ScriptInfo[] {
  let scripts: Record<string, unknown> = {};
  try { scripts = (JSON.parse(readFileSync(join(candidateDir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { return []; }
  const str = (k: string) => (typeof scripts[k] === "string" ? (scripts[k] as string) : undefined);
  return CHECK_SCRIPTS.flatMap((s) => {
    const body = str(s);
    if (body === undefined) return [];
    const pre = str(`pre${s}`), post = str(`post${s}`);
    return [{ script: s, body, ...(pre !== undefined ? { pre } : {}), ...(post !== undefined ? { post } : {}) }];
  });
}

const fold = (p: string) => p.normalize("NFC").toLowerCase();
const TEST_FILE = /\.(test|spec)\.[^/]+$/;
const BASE_DIRS = new Set(["test", "tests", "__tests__", "__mocks__", "fixtures", "scripts"]);
const BASE_FILES = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc"]);

/**
 * 변경 분류 (§6 "PR2 확정", 경로는 NFC+소문자). 새 *.test.*·*.spec.*는 먼저 "테스트 추가".
 * 기준 변경: 기존 테스트 수정·삭제, package.json·lockfile·.npmrc, *.config.*·tsconfig*.json·*.snap, 테스트 폴더·scripts/ 하위, 스크립트·훅이 직접 부르는 파일.
 * shortcut: 스크립트가 부르는 파일은 공백·셸 기호로 자른 토큰과 바뀐 경로의 일치로만 본다(일반 소스 폴더의 헬퍼는 놓칠 수 있음, 화면에 표시), 오탐·누락이 문제 되면 파서로.
 */
export function classifyChanges(changes: Pick<Change, "path" | "type">[], scripts: ScriptInfo[]): { added: string[]; baselineChanged: string[] } {
  const called = new Set(
    scripts.flatMap((s) => [s.body, s.pre ?? "", s.post ?? ""]).flatMap((t) => t.split(/[\s;&|()<>=]+/)).map((t) => fold(t.replace(/^["']|["']$/g, "").replace(/^\.\//, ""))).filter(Boolean),
  );
  const added: string[] = [], baselineChanged: string[] = [];
  for (const c of changes) {
    const p = fold(c.path), segs = p.split("/"), name = segs.at(-1)!;
    if (TEST_FILE.test(name) && c.type === "added") { added.push(c.path); continue; }
    const base = TEST_FILE.test(name) || BASE_FILES.has(name) || /\.config\.[^/]+$/.test(name) || /^tsconfig.*\.json$/.test(name) || name.endsWith(".snap")
      || segs.slice(0, -1).some((s) => BASE_DIRS.has(s)) || called.has(p);
    if (base) baselineChanged.push(c.path);
  }
  return { added, baselineChanged };
}

/**
 * 이 변경의 스크립트별 마지막 결과. 뒤에 끝나지 않은 checks_start가 있으면 그 스크립트는 결과 없음이다:
 * 재실행 결과(checks_end) 저장이 실패하면 시작만 남는데, 그 앞의 통과 기록으로 면제되면 안 된다.
 * 후보 이름으로 거르지 않는다: 변경 없는 수정(b == a)은 내용이 같으므로 a의 실패를 b도 받아야 한다(b를 골라 실패 확인을 우회하지 못하게).
 * 다른 후보는 changesHash가 다르므로 섞이지 않는다.
 */
export function latestEnds(events: SessionEvent[], changesHash: string): Partial<Record<CheckScript, ChecksEnd>> {
  const out: Partial<Record<CheckScript, ChecksEnd>> = {};
  const lastStart: Partial<Record<CheckScript, string>> = {};
  for (const e of events) {
    if ((e.type !== "checks_start" && e.type !== "checks_end") || e.changesHash !== changesHash) continue;
    if (e.type === "checks_start") { lastStart[e.script] = e.runId; delete out[e.script]; }
    // 마지막으로 시작한 실행의 끝만: 재시작 정리가 옛 실행의 interrupted를 기록 끝에 덧붙여도 최신 결과를 덮지 않는다
    else if (e.runId === lastStart[e.script]) out[e.script] = e;
  }
  return out;
}

/** 수정 1회 대상: 후보 a의 이 변경에서 최신 결과가 진짜 실패(0 아닌 종료 코드, 정리 성공)인 스크립트. timeout·signaled 등은 제외 */
export function fixTargets(events: SessionEvent[], changesHash: string): ChecksEnd[] {
  const latest = latestEnds(events.filter((e) => !("candidate" in e) || e.candidate === "a"), changesHash); // 고칠 대상은 a의 실행 로그뿐
  return CHECK_SCRIPTS.flatMap((s) => { const e = latest[s]; return e && e.outcome === "failed" && typeof e.exitCode === "number" && e.exitCode !== 0 && e.cleanupOk ? [e] : []; });
}

/** 끝나지 않은 실행(checks_start 뒤 같은 runId의 checks_end 없음) */
export function openRuns(events: SessionEvent[]): Extract<SessionEvent, { type: "checks_start" }>[] {
  const ended = new Set(events.flatMap((e) => (e.type === "checks_end" ? [e.runId] : [])));
  return events.flatMap((e) => (e.type === "checks_start" && !ended.has(e.runId) ? [e] : []));
}

/** 판정 전체. 의존성 해시는 매번 다시 계산한다(사용자 결정 2026-12-24: 테스트 뒤 npm install로 바뀐 의존성도 잡는다) */
export async function checkState(a: { candidateDir: string; source: string; changes: Pick<Change, "path" | "type">[]; changesHash: string; candidate: string; events: SessionEvent[] }): Promise<CheckState> {
  const found = detectScripts(a.candidateDir);
  // 의존성 읽기·해시 실패(권한·설치 중 변경·워커 오류)는 차단 사유로: 예외로 올리면 미테스트 확인을 거친 원본 적용까지 500으로 막힌다
  const deps = await checkDeps(a.source, a.candidateDir).catch((e: unknown): DepsResult => ({ ok: false, reasons: [`의존성 검사 실패: ${e instanceof Error ? e.message : String(e)}`] }));
  const candidateHash = deps.ok ? candidateHashOf(a.candidateDir) : "";
  const scripts = found.map((s) => (deps.ok ? { ...s, checkHash: checkHashOf({ changesHash: a.changesHash, candidateHash, depsHash: deps.depsHash, script: s.script }) } : s));
  const { added, baselineChanged } = classifyChanges(a.changes, scripts);
  const latest = latestEnds(a.events, a.changesHash);
  const passedNow = (s: ScriptInfo) => { const e = latest[s.script]; return !!e && e.outcome === "passed" && e.cleanupOk && !!s.checkHash && e.checkHash === s.checkHash; };
  const untested = scripts.length === 0 || baselineChanged.length > 0 || !scripts.every(passedNow);
  const failedChecks = scripts.filter((s) => { const e = latest[s.script]; return !!e && FAILED.has(e.outcome); }).map((s) => s.script);
  return { scripts, deps: deps.ok ? { ok: true } : deps, ...(deps.ok ? { candidateHash, depsHash: deps.depsHash } : {}), added, baselineChanged, latest, untested, failedChecks };
}
