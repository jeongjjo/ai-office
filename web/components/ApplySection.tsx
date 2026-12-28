import { useState } from "react";
import type { ApplyPreview, ChangesView } from "../../server/types.ts";
import { applyExecution, fetchApplyPreview, revertExecution, type RevertResult } from "../api.ts";

const ACTION_LABEL: Record<ApplyPreview["files"][number]["action"], string> = { write: "쓰기", delete: "삭제", mkdir: "폴더 만들기", rmdir: "폴더 지우기", skip: "이미 같음" };
const NOW_LABEL = { applied: "후보 내용", base: "원래 내용", changed: "적용 뒤 바뀜", unknown: "확인 못 함" } as const;
const STATE_LABEL = { started: "⚠️ 적용이 끝나지 않았다 (중간에 멈춤) — 되돌리기로 복구하세요", done: "✅ 원본에 적용함", reverting: "⚠️ 되돌리기가 끝나지 않았다 — 다시 되돌리세요", reverted: "되돌림" } as const;

/**
 * 원본 적용 미리보기·적용·되돌리기 (P3 PR1). 파일별 선택 적용은 없다(전체 아니면 거부).
 * canApply: 끝난 온전한 후보이고 폐기 전. 되돌리기는 사본이 없어도(폐기 뒤) 된다.
 */
export function ApplySection(props: { sessionId: string; data: ChangesView; candidate: "a" | "b"; canApply: boolean }) {
  const { data } = props;
  const [preview, setPreview] = useState<ApplyPreview | null>(null);
  const [outOfPlanOk, setOutOfPlanOk] = useState(false);
  const [untestedOk, setUntestedOk] = useState(false);
  const [failedOk, setFailedOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reverted, setReverted] = useState<RevertResult | null>(null);
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const loadPreview = () => run(async () => {
    setReverted(null);
    setPreview(await fetchApplyPreview(props.sessionId, props.candidate));
    setOutOfPlanOk(false);
    setUntestedOk(false);
    setFailedOk(false);
  });
  const apply = () => run(async () => {
    if (!preview) return;
    await applyExecution(props.sessionId, { changesHash: preview.changesHash, confirmOutOfPlan: outOfPlanOk, confirmUntested: untestedOk, confirmFailedChecks: failedOk, candidate: props.candidate });
    setPreview(null);
  });
  const revert = () => run(async () => {
    if (!confirm("이번에 쓴 파일 중 아직 후보 내용인 것만 원래대로 되돌린다. 적용 뒤 바뀐 파일은 그대로 둔다. 계속할까?")) return;
    setReverted(await revertExecution(props.sessionId, data.apply!.startedAt));
  });

  const active = data.apply && data.apply.state !== "reverted";
  const outOfPlan = preview?.files.filter((f) => f.outOfPlan).length ?? 0;
  return (
    <div className="apply-section">
      <h3>원본 적용</h3>
      {active && (
        <>
          <p className={data.apply!.state === "done" ? undefined : "warn"}>{STATE_LABEL[data.apply!.state]}</p>
          {data.apply!.candidate !== props.candidate && <p className="hint">후보 {data.apply!.candidate}를 적용함 — 이 후보({props.candidate})를 적용하려면 먼저 되돌리세요.</p>}
          <ul>{data.apply!.files.map((f) => <li key={f.path}><code>{f.path}</code> — {NOW_LABEL[f.now]}</li>)}</ul>
          <button disabled={busy} onClick={revert}>되돌리기</button>
        </>
      )}
      {reverted && (
        <div aria-live="polite">
          <p>{reverted.restored}개 파일을 되돌렸다.</p>
          {reverted.kept.length > 0 && <><p className="warn">그대로 둔 파일 {reverted.kept.length}개</p><ul>{reverted.kept.map((k) => <li key={k.path}><code>{k.path}</code> — {k.reason}</li>)}</ul></>}
          {reverted.baselineTampered.length > 0 && <><p className="warn">기준 스냅샷이 손상돼 복원하지 않은 파일 {reverted.baselineTampered.length}개 — 직접 확인하세요</p><ul>{reverted.baselineTampered.map((p) => <li key={p}><code>{p}</code></li>)}</ul></>}
        </div>
      )}
      {!active && props.canApply && !preview && <button disabled={busy} onClick={loadPreview}>적용 미리보기</button>}
      {!active && props.canApply && preview && (
        <>
          {preview.conflicts.length > 0 ? (
            <>
              <p className="warn">적용할 수 없다 ({preview.conflicts.length}건). 아무것도 쓰지 않았다.</p>
              <ul>{preview.conflicts.map((c, i) => <li key={i}>{c.path && <code>{c.path}</code>}{c.path && " — "}{c.reason}</li>)}</ul>
            </>
          ) : (
            <>
              <ul>
                {preview.files.map((f) => (
                  <li key={f.path}>
                    {ACTION_LABEL[f.action]} <code>{f.path}</code>
                    {f.outOfPlan && <span className="out-of-plan">계획 밖</span>}
                    {f.unreviewed && <span className="out-of-plan">내용 검토 안 됨</span>}
                  </li>
                ))}
              </ul>
              {outOfPlan > 0 && (
                <label><input type="checkbox" checked={outOfPlanOk} onChange={(e) => setOutOfPlanOk(e.target.checked)} /> 계획 밖 변경 {outOfPlan}개를 확인했다</label>
              )}
              {preview.untested
                ? <label className="warn"><input type="checkbox" checked={untestedOk} onChange={(e) => setUntestedOk(e.target.checked)} /> 테스트를 통과하지 않은 변경임을 알고 적용한다 (미실행·실패·기준 변경·실행 뒤 의존성 바뀜 포함)</label>
                : <p>✅ 감지한 테스트가 모두 지금 후보·의존성으로 통과했다.</p>}
              {preview.failedChecks.length > 0 && (
                <label className="warn"><input type="checkbox" checked={failedOk} onChange={(e) => setFailedOk(e.target.checked)} /> 최근 테스트가 실패했다 ({preview.failedChecks.join(", ")}). 알고 적용한다</label>
              )}
              <p className="hint">파일마다 쓰기 직전에 다시 확인하지만, 확인과 쓰기 사이에 바뀐 파일은 덮어쓸 수 있다. 커밋은 하지 않는다.</p>
              <button disabled={busy || (preview.untested && !untestedOk) || (preview.failedChecks.length > 0 && !failedOk) || (outOfPlan > 0 && !outOfPlanOk)} onClick={apply}>원본에 적용</button>
            </>
          )}
          <button disabled={busy} onClick={loadPreview}>다시 판정</button>
        </>
      )}
      <p className="form-error" aria-live="polite">{error}</p>
    </div>
  );
}
