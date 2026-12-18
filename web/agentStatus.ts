import type { AgentInfo, AgentStatus } from "../server/types.ts";

/** 서버 openaiCompat.ts의 DEFAULT_LOCAL_BASE_URL과 같은 값 (서버 모듈은 node 의존이라 import하지 않는다, 테스트로 일치 확인) */
export const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:11434/v1";
/** 창 포커스 자동 재확인 최소 간격 */
export const FOCUS_REFRESH_MIN_MS = 10_000;

const LABELS: Record<AgentStatus["state"], string> = {
  ok: "연결됨", missing: "미설치", auth: "로그인 필요", unreachable: "연결 안 됨", no_model: "모델 없음", error: "오류",
};

export function statusLabel(s: AgentStatus): string {
  return LABELS[s.state] ?? "오류";
}

/** 선택할 수 없는 이유. null이면 선택 가능. */
export function unavailableReason(a: AgentInfo, opts: { referenceDir: boolean }): string | null {
  if (a.status.state !== "ok") return statusLabel(a.status);
  if (opts.referenceDir && !a.capabilities.readFiles) return "참고 폴더 미지원";
  return null;
}

export function visibleAgents(list: AgentInfo[]): AgentInfo[] {
  return list.filter((a) => !a.hidden);
}

/**
 * 폼 선택값 정리: 목록에서 사라진(숨긴) 에이전트를 고른 칸은 선택 가능한 첫 에이전트로 바꾼다.
 * 목록에 있는 선택은 상태가 나빠도 그대로 둔다(사용자가 고른 것, 시작 때 서버가 안내).
 */
export function reconcileSelection(ids: string[], agents: AgentInfo[]): string[] {
  const known = new Set(agents.map((a) => a.id));
  if (ids.every((id) => known.has(id))) return ids;
  const fallback = agents.find((a) => !unavailableReason(a, { referenceDir: false }))?.id ?? agents[0]?.id ?? "";
  return ids.map((id) => (known.has(id) ? id : fallback));
}
