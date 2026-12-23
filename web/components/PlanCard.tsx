import { useState } from "react";
import { ApprovalError } from "../api.ts";
import type { SessionView } from "../sessionView.ts";

/**
 * 계획 승인 카드. 계획 본문은 채팅의 "계획" 발언(SafeMarkdown)으로 보이므로 여기선 요약·누락 섹션·제외 파일과 승인·거부만.
 * 낡은 승인(409)이면 바뀐 경로와 "다시 계획"(서버가 저장된 입력으로 새 세션을 만든 뒤 기존 계획 거부).
 * 끝난 세션은 "같은 입력으로 다시 계획"(기존 기록은 그대로, 새 세션만).
 */
export function PlanCard(props: {
  view: SessionView;
  disabled: boolean;
  onApprove: (hashes: { planHash: string; baselineHash: string }) => Promise<void>;
  onReject: () => Promise<void>;
  onReplan: () => Promise<void>;
}) {
  const plan = props.view.exec?.plan;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; paths: string[]; stale: boolean } | null>(null);
  // 끝난 실행(중단·실패·중지·완료)은 저장된 입력으로 새 세션을 만들어 다시 시작한다 (중단된 세션은 재승인·재시도 불가)
  const ended = ["done", "failed", "stopped", "interrupted"].includes(props.view.status);
  const waiting = props.view.status === "awaiting_approval" && !props.view.exec?.approved;
  const act = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), paths: e instanceof ApprovalError ? e.paths : [], stale: e instanceof ApprovalError && e.status === 409 && e.paths.length > 0 });
    } finally {
      setBusy(false);
    }
  };
  const replan = ended && (
    <div className="plan-actions">
      <button disabled={busy || props.disabled} onClick={act(props.onReplan)}>{props.disabled ? "다른 세션 진행 중" : "같은 입력으로 다시 계획"}</button>
    </div>
  );
  const errorBox = (
    <div aria-live="polite">
      {error && (
        <div className="form-error">
          <p>{error.message}</p>
          {error.paths.length > 0 && <ul className="path-list">{error.paths.slice(0, 50).map((p) => <li key={p}><code>{p}</code></li>)}</ul>}
          {error.stale && <button disabled={busy} onClick={act(props.onReplan)}>다시 계획</button>}
        </div>
      )}
    </div>
  );
  // 계획이 나오기 전에 끝난 세션(계획 중 중지·원본 변경 실패)도 다시 계획할 수 있어야 한다
  if (!plan) return replan ? <section className="plan-card" aria-label="구현 계획 없음">{replan}{errorBox}</section> : null;
  return (
    <section className="plan-card" aria-labelledby="plan-card-title">
      <h2 id="plan-card-title">📋 구현 계획 {props.view.exec?.approved ? "· 승인됨" : waiting ? "· 승인 대기" : ""}</h2>
      <p>원본 파일 {plan.fileCount.toLocaleString()}개 · {plan.byteCount < 1024 ? `${plan.byteCount}B` : `${Math.round(plan.byteCount / 1024).toLocaleString()}KB`} · 예상 변경 파일 {plan.expectedFiles.length}개</p>
      {plan.missingSections.length > 0 && <p className="warn">⚠️ 계획에 빠진 섹션: {plan.missingSections.join(", ")}</p>}
      {plan.expectedFiles.length > 0 && (
        <details>
          <summary>예상 변경 파일 {plan.expectedFiles.length}개</summary>
          <ul className="path-list">{plan.expectedFiles.map((f) => <li key={f}><code>{f}</code></li>)}</ul>
        </details>
      )}
      <details>
        <summary>사본에서 빠지는 파일 {plan.excluded.length}개 (비밀·의존성·.git 등)</summary>
        <ul className="path-list">{plan.excluded.map((x) => <li key={x.path}><code>{x.path}</code> — {x.reason}</li>)}</ul>
      </details>
      {waiting && (
        <div className="plan-actions">
          <button className="primary" disabled={busy || props.disabled} onClick={act(() => props.onApprove({ planHash: plan.planHash, baselineHash: plan.baselineHash }))}>
            {props.disabled ? "다른 세션 진행 중" : "승인하고 구현"}
          </button>
          <button disabled={busy} onClick={act(props.onReject)}>거부</button>
        </div>
      )}
      {replan}
      {errorBox}
    </section>
  );
}
