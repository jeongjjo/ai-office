/** probe-sandbox 판정 (순수 함수, 테스트 대상). 판정 불가·누락·원인 미상 실패는 모두 불합격이다. */
import { relative, isAbsolute } from "node:path";

export type Rule = "file-write" | "home-read" | "net" | "localhost" | "unix" | "mach" | "signal";
export type ProfilePaths = { copy: string; home: string; tmp: string; realHome: string; nodePrefix: string };
const q = (p: string) => JSON.stringify(p); // SBPL 문자열 = JSON 문자열 표기와 같다

/**
 * 쓰기·unix 소켓은 사본·임시 HOME·TMPDIR만, HOME 아래 내용 읽기는 막고 사본·Node만 연다, 외부망·DNS·localhost 전체 차단,
 * mach-lookup은 libinfo(getpwuid, Node os.userInfo)만, signal은 같은 샌드박스만 (뒤 규칙이 앞 규칙을 덮는다, PR2a 확정).
 * unix 규칙은 IP 규칙보다 앞에 둔다: 뒤에 두면 `(deny network-outbound (remote unix-socket))`이 TCP까지 덮는다(실측). SBPL localhost는 ::1·이 컴퓨터 LAN 주소도 포함한다(실측).
 * omit: 원인 대조용으로 규칙 하나를 뺀다(실측 전용). localhost는 빼면 "*:*" deny에 걸리므로 allow로 바꾼다.
 */
export function profile(p: ProfilePaths & { allowLocalhost?: boolean; omit?: Rule; denyDefault?: boolean; extra?: string }): string {
  const inside = `(subpath ${q(p.copy)}) (subpath ${q(p.home)}) (subpath ${q(p.tmp)})`;
  const rules: Record<Rule, string> = {
    "file-write": `(deny file-write* (subpath "/"))\n(allow file-write* ${inside} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    "home-read": `(deny file-read-data (subpath ${q(p.realHome)}))\n(allow file-read-data ${inside} (subpath ${q(p.nodePrefix)}))`,
    // remote unix-socket 안에 경로 필터를 여러 개 넣으면 첫 번째만 먹는다(실측) → 경로마다 한 줄
    unix: [`(deny network-outbound (remote unix-socket))`, ...[p.copy, p.home, p.tmp].map((d) => `(allow network-outbound (remote unix-socket (subpath ${q(d)})))`)].join("\n"),
    net: `(deny network-outbound (remote ip "*:*"))`,
    localhost: `(${p.allowLocalhost || p.omit === "localhost" ? "allow" : "deny"} network-outbound (remote ip "localhost:*"))`,
    mach: `(deny mach-lookup)\n(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))`,
    signal: `(deny signal)\n(allow signal (target same-sandbox))`,
  };
  const body = (Object.keys(rules) as Rule[]).filter((r) => r !== p.omit || r === "localhost").map((r) => rules[r]);
  return `(version 1)\n${p.denyDefault ? DENY_DEFAULT_BASE : "(allow default)"}\n${p.extra ? `${p.extra}\n` : ""}${body.join("\n")}\n`;
}

/** (deny default) 실험용 바탕(실측 2026-12-24): 범주만 열고 경로·대상 제한은 아래 규칙이 덮는다. 여기 없는 범주(lsopen·iokit·IPC 세마포어·process-info 등)는 막힌다.
 * network-bind·inbound가 없으면 테스트의 listen이 EPERM으로 깨진다(실측). extra = 원인 대조용 추가 허용(바탕이 따로 막는 범주) */
const DENY_DEFAULT_BASE = "(deny default)\n(allow process-fork process-exec file-read* file-write* file-ioctl sysctl-read ipc-posix-shm* network-outbound network-bind network-inbound mach-lookup signal)";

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
