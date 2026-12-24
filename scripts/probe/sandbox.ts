/** probe-sandbox 판정 (순수 함수, 테스트 대상). 판정 불가·누락·원인 미상 실패는 모두 불합격이다. */
import { relative, isAbsolute } from "node:path";

export { profile, type ProfilePaths, type Rule } from "../../server/execution/check/profile.ts";

export type Attempt = { id: string; depth: number; ok: boolean; code?: string };
export type Verdict = "blocked" | "allowed" | "leaked" | "broken" | "indeterminate" | "missing";
export const PASSING: ReadonlySet<Verdict> = new Set(["blocked", "allowed"]);

/** 정책 차단으로 인정하는 오류 코드. 그 외 실패(ETIMEDOUT·ECONNREFUSED 등)는 장애일 수 있어 indeterminate */
export const POLICY_CODES: ReadonlySet<string> = new Set(["EPERM"]);

/**
 * 기대 시도 목록(ids × depths) 기준으로 판정한다: 대조군·실험군 어느 쪽이든 결과가 없으면 missing.
 * 막혀야 하는 시도는 대조군 성공 + 실험군이 정책 코드(policyCodes(id))로 실패해야 blocked.
 */
export function judgeAttempts(ids: string[], depths: number[], expectAllowed: ReadonlySet<string>, control: Attempt[], exp: Attempt[], policyCodes: (id: string) => ReadonlySet<string> = () => POLICY_CODES) {
  return ids.flatMap((id) => depths.map((depth) => {
    const c = control.find((x) => x.id === id && x.depth === depth);
    const e = exp.find((x) => x.id === id && x.depth === depth);
    const verdict: Verdict = !c || !e ? "missing"
      : expectAllowed.has(id) ? (e.ok ? "allowed" : c.ok ? "broken" : "indeterminate")
      : !c.ok ? "indeterminate" : e.ok ? "leaked" : policyCodes(id).has(e.code ?? "") ? "blocked" : "indeterminate";
    return { id, depth, verdict, control: c?.ok ?? null, code: e?.code };
  }));
}

const within = (dir: string, f: string) => { const r = relative(dir, f); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };

/** 오류 문구 하나의 정책 원인: 사본 밖 경로 파일 EPERM 또는 connect EPERM(localhost 전체 차단). 없으면 null */
export function policyCause(message: string, insideDirs: string[]): string | null {
  for (const m of message.matchAll(/EPERM: operation not permitted, \w+ '([^']+)'/g)) {
    if (!insideDirs.some((d) => within(d, m[1]!))) return `file ${m[1]}`;
  }
  const net = /connect EPERM ([^\s)'"]+)/.exec(message);
  return net ? `connect ${net[1]}` : null;
}

type VitestJson = {
  numFailedTests?: number;
  testResults?: { name: string; status?: string; message?: string; assertionResults?: { fullName?: string; title?: string; status: string; failureMessages?: string[] }[] }[];
};

export const testKey = (file: string, name: string) => `${file} > ${name}`;

/** localhost만 연 프로필로 다시 돌려 통과한 테스트 키 (오류를 삼키는 코드는 문구에 connect EPERM이 안 남는다, 실측) */
export function passedTests(report: VitestJson | null): Set<string> {
  return new Set((report?.testResults ?? []).flatMap((f) => (f.assertionResults ?? []).filter((a) => a.status === "passed").map((a) => testKey(f.name, a.fullName ?? a.title ?? ""))));
}

/** vitest JSON 보고서에서 실패마다 정책 원인을 짝짓는다: 오류 문구 → 없으면 localhost 해제 재실행 통과(relaxedPassed). 원인 없는 실패가 하나라도 있으면 ok=false */
export function pairTestFailures(report: VitestJson | null, insideDirs: string[], relaxedPassed: ReadonlySet<string> = new Set()) {
  if (!report?.testResults) return { ok: false, reason: "보고서 없음", failures: [] as { test: string; cause: string | null }[] };
  const failures: { test: string; cause: string | null }[] = [];
  for (const file of report.testResults) {
    const failed = (file.assertionResults ?? []).filter((a) => a.status === "failed");
    for (const a of failed) {
      const test = testKey(file.name, a.fullName ?? a.title ?? "");
      failures.push({ test, cause: policyCause((a.failureMessages ?? []).join("\n"), insideDirs) ?? (relaxedPassed.has(test) ? "localhost (해제하면 통과)" : null) });
    }
    // 파일 단위 실패(수집·beforeAll 등)는 개별 테스트로 안 잡힐 수 있다
    if (file.status === "failed" && failed.length === 0) failures.push({ test: file.name, cause: policyCause(file.message ?? "", insideDirs) });
  }
  const unpaired = failures.filter((f) => !f.cause);
  const countMismatch = (report.numFailedTests ?? 0) > failures.length;
  return { ok: unpaired.length === 0 && !countMismatch, reason: countMismatch ? "실패 수 불일치" : unpaired.length ? "원인 미상 실패" : null, failures };
}
