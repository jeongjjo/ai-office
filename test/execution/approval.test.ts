import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvePlan, assertReview, planHashOf, StaleApprovalError, transition, type ExecEvent } from "../../server/execution/approval.ts";
import { freezeCandidate } from "../../server/execution/changes.ts";
import { scanSource } from "../../server/execution/manifest.ts";
import { makeEnv, PLAN, workspace } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

describe("approvePlan", () => {
  it("계획 때 보인 해시와 지금이 같으면 승인", () => {
    const scan = scanSource(env.src);
    const a = approvePlan({ source: env.src, plan: PLAN, shownPlanHash: planHashOf(PLAN), shownBaselineHash: scan.baselineHash, planScan: scan.integrityEntries });
    expect(a.baselineHash).toBe(scan.baselineHash);
    expect(a.copyHash).toBe(scan.copyHash);
  });

  it("계획이 화면과 다르면 거부", () => {
    const scan = scanSource(env.src);
    expect(() => approvePlan({ source: env.src, plan: `${PLAN}x`, shownPlanHash: planHashOf(PLAN), shownBaselineHash: scan.baselineHash, planScan: scan.integrityEntries }))
      .toThrow(StaleApprovalError);
  });

  it("승인 전 원본 변경은 제외 파일만 바뀌어도 거부하고 바뀐 경로를 알려 준다", () => {
    const scan = scanSource(env.src);
    writeFileSync(join(env.src, ".env"), "SECRET=2\n");
    try {
      approvePlan({ source: env.src, plan: PLAN, shownPlanHash: planHashOf(PLAN), shownBaselineHash: scan.baselineHash, planScan: scan.integrityEntries });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(StaleApprovalError);
      expect((e as StaleApprovalError).paths).toEqual([".env"]);
    }
  });
});

describe("assertReview", () => {
  it("리뷰 뒤 같은 크기 바이너리·모드 변경은 무효", () => {
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 9;\n");
    const reviewed = freezeCandidate(ws);
    expect(assertReview(reviewed, ws).changesHash).toBe(reviewed.changesHash);
    writeFileSync(join(ws.dir, "bin.dat"), Buffer.from([4, 3, 2, 1]));
    expect(() => assertReview(reviewed, ws)).toThrow(StaleApprovalError);
    const again = freezeCandidate(ws);
    chmodSync(join(ws.dir, "a.ts"), 0o600);
    expect(() => assertReview(again, ws)).toThrow(StaleApprovalError);
  });
});

describe("transition", () => {
  it("정상 흐름은 apply_approval까지", () => {
    let s = transition("planning", "plan_ready");
    for (const e of ["approve", "workspace_ready", "implemented", "reviewed"] as ExecEvent[]) s = transition(s, e);
    expect(s).toBe("apply_approval");
  });

  it("수정 단계 없음, 승인 없이 준비 불가, 끝난 상태에서 못 나감", () => {
    expect(() => transition("reviewing", "fix" as ExecEvent)).toThrow();
    expect(() => transition("planning", "approve")).toThrow();
    expect(() => transition("plan_approval", "workspace_ready")).toThrow();
    expect(() => transition("discarded", "approve")).toThrow();
    expect(transition("failed", "inspect")).toBe("apply_approval");
  });
});
