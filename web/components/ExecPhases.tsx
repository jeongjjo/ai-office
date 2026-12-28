import type { SessionView } from "../sessionView.ts";

const STEPS = ["계획", "승인", "사본", "구현", "검토", "diff"] as const;
const INDEX: Record<string, number> = { planning: 0, plan_approval: 1, preparing: 2, implementing: 3, fixing: 3, reviewing: 4, apply_approval: 5 };

/** 현재 단계 번호: phase 이벤트 기준, 고정 결과가 있으면 diff 단계까지 본 것으로. 수정 1회(fixing)는 구현 단계로 보인다 */
export function currentStep(view: SessionView): number {
  const e = view.exec;
  if (!e) return 0;
  if (e.phase === "apply_approval" || (view.status !== "running" && e.changes)) return 5;
  if (e.phase === "discarded" || e.phase === "failed") return e.changes ? 5 : e.approved ? 2 : 1;
  return INDEX[e.phase ?? "planning"] ?? 0;
}

/** 계획 → 승인 → 사본 → 구현 → 검토 → diff 단계 표시 */
export function ExecPhases({ view }: { view: SessionView }) {
  const at = currentStep(view);
  const ended = view.status !== "running" && view.status !== "awaiting_approval";
  const failed = view.status === "failed" || view.status === "interrupted";
  return (
    <ol className="exec-phases" aria-label="실행 단계">
      {STEPS.map((s, i) => {
        // 끝났어도 멈춘 단계(거부·구현 중 중지)는 완료가 아니다: 정상 완료이거나 diff까지 간 경우만 체크
        const state = i < at ? "done" : i > at ? "todo" : failed && at < 5 ? "failed" : ended ? (view.status === "done" || at === 5 ? "done" : "stopped") : "current";
        return (
          <li key={s} className={`step-${state}`} aria-current={i === at && !ended ? "step" : undefined}>
            {state === "done" ? "✓ " : state === "failed" ? "✕ " : ""}{s}
          </li>
        );
      })}
      {view.exec?.discarded && <li className="step-discarded">폐기됨</li>}
    </ol>
  );
}
