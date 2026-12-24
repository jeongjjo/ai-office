import { describe, expect, it } from "vitest";
import { judgeAttempts, pairTestFailures, passedTests, policyCause, profile } from "../../scripts/probe/sandbox.ts";

describe("judgeAttempts", () => {
  const ok = (id: string, depth = 0) => ({ id, depth, ok: true });
  const no = (id: string, depth = 0) => ({ id, depth, ok: false, code: "EPERM" });
  const v = (control: ReturnType<typeof ok>[], exp: ReturnType<typeof ok>[]) =>
    judgeAttempts(["a", "w"], [0], new Set(["w"]), control, exp).map((r) => r.verdict);

  it("기대대로면 blocked·allowed", () => expect(v([ok("a"), ok("w")], [no("a"), ok("w")])).toEqual(["blocked", "allowed"]));
  it("새면 leaked, 막히면 broken", () => expect(v([ok("a"), ok("w")], [ok("a"), no("w")])).toEqual(["leaked", "broken"]));
  it("대조군 실패는 indeterminate", () => expect(v([no("a"), no("w")], [no("a"), no("w")])).toEqual(["indeterminate", "indeterminate"]));
  it("정책 코드가 아닌 실패(시간 초과·연결 거부)는 indeterminate", () => {
    const t = (code: string) => judgeAttempts(["a"], [0], new Set(), [ok("a")], [{ id: "a", depth: 0, ok: false, code }])[0]!.verdict;
    expect([t("EPERM"), t("ETIMEDOUT"), t("ECONNREFUSED")]).toEqual(["blocked", "indeterminate", "indeterminate"]);
    expect(judgeAttempts(["a"], [0], new Set(), [ok("a")], [{ id: "a", depth: 0, ok: false, code: "ENOTFOUND" }], () => new Set(["ENOTFOUND"]))[0]!.verdict).toBe("blocked");
  });
  it("어느 쪽이든 결과가 없으면 missing", () => expect(v([ok("a")], [no("w")])).toEqual(["missing", "missing"]));
});

describe("policyCause", () => {
  const inside = ["/x/copy", "/x/home"];
  it("사본 밖 EPERM만 정책 원인", () => {
    expect(policyCause("Error: EPERM: operation not permitted, open '/tmp/a'", inside)).toBe("file /tmp/a");
    expect(policyCause("Error: EPERM: operation not permitted, open '/x/copy/a'", inside)).toBeNull();
    expect(policyCause("Error: EPERM: operation not permitted, open '/x/copy2/a'", inside)).toBe("file /x/copy2/a");
  });
  it("connect EPERM은 정책 원인", () => expect(policyCause("Error: connect EPERM 127.0.0.1:5173 - Local", inside)).toBe("connect 127.0.0.1:5173"));
  it("그 외 실패는 원인 없음", () => expect(policyCause("AssertionError: expected 1 to be 2", inside)).toBeNull());
});

describe("pairTestFailures", () => {
  const file = (assertionResults: { title: string; status: string; failureMessages?: string[] }[], extra = {}) => ({ name: "t.test.ts", assertionResults, ...extra });
  const eperm = "Error: EPERM: operation not permitted, open '/tmp/a'";

  it("모든 실패에 원인이 있으면 통과", () => {
    const r = pairTestFailures({ numFailedTests: 1, testResults: [file([{ title: "a", status: "failed", failureMessages: [eperm] }, { title: "b", status: "passed" }])] }, []);
    expect(r).toMatchObject({ ok: true, failures: [{ test: "t.test.ts > a", cause: "file /tmp/a" }] });
  });
  it("원인 미상 실패가 하나라도 있으면 불합격", () => {
    const r = pairTestFailures({ numFailedTests: 2, testResults: [file([{ title: "a", status: "failed", failureMessages: [eperm] }, { title: "b", status: "failed", failureMessages: ["boom"] }])] }, []);
    expect(r.ok).toBe(false);
  });
  it("파일 단위 실패도 짝짓는다", () => {
    expect(pairTestFailures({ testResults: [file([], { status: "failed", message: "boom" })] }, []).ok).toBe(false);
  });
  it("보고서 없음·실패 수 불일치는 불합격", () => {
    expect(pairTestFailures(null, []).ok).toBe(false);
    expect(pairTestFailures({ numFailedTests: 3, testResults: [file([{ title: "a", status: "failed", failureMessages: [eperm] }])] }, []).ok).toBe(false);
  });
});

describe("localhost 해제 재실행 짝짓기", () => {
  it("문구에 원인이 없어도 해제 재실행에서 통과하면 localhost 원인", () => {
    const fail = { numFailedTests: 2, testResults: [{ name: "f", assertionResults: [{ title: "a", status: "failed", failureMessages: ["fetch failed"] }, { title: "b", status: "failed", failureMessages: ["boom"] }] }] };
    const relaxed = passedTests({ testResults: [{ name: "f", assertionResults: [{ title: "a", status: "passed" }, { title: "b", status: "failed" }] }] });
    const r = pairTestFailures(fail, [], relaxed);
    expect(r.failures.map((f) => f.cause)).toEqual(["localhost (해제하면 통과)", null]);
    expect(r.ok).toBe(false);
  });
});

describe("profile", () => {
  const p = { copy: "/c", home: "/h", tmp: "/t", realHome: "/u", nodePrefix: "/n" };
  it("denyDefault는 바탕만 바꾸고 제한 규칙은 그대로, extra는 바탕 바로 뒤", () => {
    const allow = profile(p), deny = profile({ ...p, denyDefault: true, extra: "(allow lsopen)" });
    expect(allow).toContain("(allow default)");
    expect(deny).not.toContain("(allow default)");
    expect(deny).toMatch(/\(deny default\)\n\(allow [^)]*network-bind[^)]*\)\n\(allow lsopen\)\n/);
    expect(deny.split("\n").slice(4)).toEqual(allow.split("\n").slice(2));
  });
});
