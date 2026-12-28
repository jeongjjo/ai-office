import type { Role, SessionStatus } from "../server/types.ts";
import type { SlotState } from "./sessionView.ts";

export const ROLE_LABELS: Record<Role, string> = { proposer: "제안자", critic: "비판자", free: "자유 토론자" };
export const STATUS_LABELS: Record<SessionStatus | "idle", string> = {
  idle: "대기", running: "진행 중", done: "완료", failed: "실패", stopped: "중지됨", interrupted: "중단됨", awaiting_approval: "승인 대기",
};
export const SLOT_LABELS: Record<SlotState, string> = {
  idle: "대기", thinking: "생각 중", tool: "도구 사용", writing: "작성 중", error: "오류",
};

/** 실행 모드: 역할·라운드(1 계획, 2 구현, 3 검토, 4 수정, 5 재검토) 표시 이름 */
export const EXEC_ROLE_LABELS: Partial<Record<Role, string>> = { proposer: "구현자", critic: "검토자" };
export const EXEC_ROUND_LABELS: Record<number, string> = { 1: "계획", 2: "구현", 3: "검토", 4: "수정", 5: "재검토" };
