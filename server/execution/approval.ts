/**
 * 계획 승인과 실행 상태 전이. 해시는 화면에 보인 값을 믿지 않고 함수 안에서 다시 계산한다.
 * 계획 때 baselineHash를 계산해 보여 주고, 승인 때 다시 계산해 같을 때만 승인한다 (계획 작성 중 원본 변경도 무효).
 */
import { realpathSync } from "node:fs";
import { nanoid } from "nanoid";
import { freezeCandidate, type FrozenCandidate } from "./changes.ts";
import { diffEntries, scanSource, sha256, StaleApprovalError, type Entry, type Excluded, type IntegrityEntry } from "./manifest.ts";
import type { VerifiedWorkspace } from "./workspace.ts";
import type { ExecPhase } from "../types.ts";

export { StaleApprovalError };

export interface Approval {
  id: string; // 실행 id (외부 저장 경로 이름)
  source: string; // 원본 실경로
  planHash: string;
  baselineHash: string;
  copyHash: string;
  copyEntries: Entry[];
  integrityEntries: IntegrityEntry[];
  excluded: Excluded[];
  approvedAt: string;
}

export const planHashOf = (plan: string) => sha256(plan);

/**
 * planScan = 계획 때 보여 준 스캔의 integrityEntries (바뀐 경로를 알려 주려고만 쓴다. 판정은 해시로).
 * 계획·원본 중 하나라도 화면에 보인 것과 다르면 StaleApprovalError.
 */
export function approvePlan(req: {
  id?: string; // 실행 id = 세션 id (외부 저장 경로를 세션과 맞춘다). 없으면 새로 만든다
  source: string; plan: string; shownPlanHash: string; shownBaselineHash: string; planScan: readonly IntegrityEntry[];
}): Approval {
  const planHash = planHashOf(req.plan);
  if (planHash !== req.shownPlanHash) throw new StaleApprovalError("승인한 계획이 화면의 계획과 다르다");
  const scan = scanSource(req.source);
  if (scan.baselineHash !== req.shownBaselineHash) {
    throw new StaleApprovalError("계획 이후 원본이 바뀌었다", diffEntries(req.planScan, scan.integrityEntries));
  }
  return {
    id: req.id ?? nanoid(), source: realpathSync(req.source), planHash, baselineHash: scan.baselineHash, copyHash: scan.copyHash,
    copyEntries: scan.copyEntries, integrityEntries: scan.integrityEntries, excluded: scan.excluded, approvedAt: new Date().toISOString(),
  };
}

/** 리뷰가 지금 후보를 대상으로 한 것인지: 후보를 다시 고정해 changesHash를 대조한다 (리뷰 뒤 같은 크기 바이너리·모드 변경도 무효) */
export function assertReview(review: { changesHash: string }, ws: VerifiedWorkspace): FrozenCandidate {
  const now = freezeCandidate(ws);
  if (now.changesHash !== review.changesHash) {
    throw new StaleApprovalError("리뷰 이후 후보가 바뀌었다");
  }
  return now;
}

export type ExecState = ExecPhase;
export type ExecEvent = "plan_ready" | "approve" | "reject" | "workspace_ready" | "implemented" | "reviewed" | "fail" | "inspect" | "discard";

// 수정(fixing)은 전이를 쓰지 않는다: fix_start·fix_end 이벤트로 판정 (P3 PR3). 적용(applying)은 P3
const TRANSITIONS: Record<ExecState, Partial<Record<ExecEvent, ExecState>>> = {
  planning: { plan_ready: "plan_approval", fail: "failed" },
  plan_approval: { approve: "preparing", reject: "discarded" },
  preparing: { workspace_ready: "implementing", fail: "failed" },
  implementing: { implemented: "reviewing", fail: "failed" },
  reviewing: { reviewed: "apply_approval", fail: "failed" },
  fixing: {},
  apply_approval: { discard: "discarded" },
  failed: { inspect: "apply_approval", discard: "discarded" }, // 부분 diff 검토
  discarded: {},
};

export class InvalidTransitionError extends Error {}

/** 순수 상태 전이. 허용되지 않은 조합은 예외 (approve는 사용자 HTTP 요청에서만 만든다) */
export function transition(state: ExecState, event: ExecEvent): ExecState {
  const next = TRANSITIONS[state]?.[event];
  if (!next) throw new InvalidTransitionError(`${state}에서 ${event} 불가`);
  return next;
}
