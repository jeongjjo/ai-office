import { useEffect, useState } from "react";
import type { ChangesView } from "../../server/types.ts";
import { fetchChanges } from "../api.ts";
import { ApplySection } from "./ApplySection.tsx";
import { ChecksSection } from "./ChecksSection.tsx";
import { defaultCandidate, fixUnchanged, type Candidate, type SessionView } from "../sessionView.ts";

const TYPE_MARK = { added: "A", modified: "M", deleted: "D" } as const;
const REVIEW_LABEL: Record<ChangesView["review"]["status"], string> = {
  ok: "리뷰", partial: "부분 리뷰 (diff가 길거나 바이너리·큰 파일이라 일부 내용을 검토자가 못 봄)", none: "리뷰 없음 (검토 실패 또는 검토 전 종료)", invalid: "리뷰 무효 (리뷰 뒤 사본이 바뀜)", unstructured: "구조화 실패 (원문 그대로)",
};

/** 파일별 diff·계획 밖 변경·리뷰·경고·폐기. 리뷰·diff는 텍스트로만 보인다(마크다운 렌더링 없음) */
export function ChangesPanel(props: { sessionId: string; view: SessionView; onDiscard: () => Promise<void>; onCheckStarted: () => Promise<void> }) {
  const { view } = props;
  const hasB = !!view.exec?.changes?.b;
  // 사용자가 탭을 고르기 전엔 서버 기본값과 같은 규칙 (b가 새로 고정되면 b로 넘어간다)
  const [picked, setPicked] = useState<Candidate | null>(null);
  const candidate: Candidate = hasB ? picked ?? defaultCandidate(view.exec) : "a";
  const changesSeq = view.exec?.changes?.[candidate]?.seq;
  // 어느 후보 응답인지 같이 둔다: 탭을 바꾸면 다른 후보 내용을 보이지 않되, 같은 후보 다시 읽기 중엔 기존 내용을 유지 (하위 섹션 상태 보존)
  const [loaded, setData] = useState<{ candidate: Candidate; view: ChangesView } | null>(null);
  const data = loaded?.candidate === candidate ? loaded.view : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 고정·리뷰·폐기 때마다 다시 읽는다 (변조 판정은 서버가 지금 사본을 재스캔)
  // 늦게 도착한 옛 응답이 최신 리뷰·변조 경고를 덮지 않게: 정리 함수가 이전 요청 결과를 버린다
  useEffect(() => {
    if (changesSeq === undefined) return;
    let stale = false;
    setError(null);
    fetchChanges(props.sessionId, candidate).then(
      (d) => !stale && setData({ candidate, view: d }),
      (e) => !stale && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => { stale = true; };
  }, [props.sessionId, candidate, changesSeq, view.exec?.review, view.exec?.discarded, view.exec?.applySeq, view.status]);
  const ended = view.status !== "running" && view.status !== "awaiting_approval";
  const discard = async () => {
    if (!confirm("작업 사본을 지운다. 계획·patch·리뷰 기록은 남는다. 계속할까?")) return;
    setBusy(true);
    setError(null);
    try {
      await props.onDiscard();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (changesSeq === undefined) {
    // 사본은 만들었지만 변경 고정 전에 끝남(링크·특수 파일 거부 등): diff는 없어도 사본 폐기는 할 수 있어야 한다
    if (view.exec?.workspaceFiles === undefined || !ended) return null;
    return (
      <section className="changes-panel" aria-labelledby="changes-title">
        <h2 id="changes-title">🧾 변경 내용 없음{view.exec.discarded ? " · 사본 폐기됨" : " (고정 전에 끝남)"}</h2>
        {!view.exec.discarded && <button disabled={busy} onClick={discard}>사본 폐기</button>}
        <p className="form-error" aria-live="polite">{error}</p>
      </section>
    );
  }
  const fix = view.exec?.fix;
  const tabs = hasB && (
    <div className="candidate-tabs" role="tablist" aria-label="후보">
      {(["a", "b"] as const).map((c) => (
        <button key={c} role="tab" aria-selected={c === candidate} onClick={() => setPicked(c)}>후보 {c}{c === "a" ? " (처음 구현)" : " (수정 1회)"}{c === "b" && view.exec?.changes?.b?.partial ? " · 부분" : ""}</button>
      ))}
    </div>
  );
  const fixNote = (
    <>
      {fix && fix.outcome !== "done" && <p className="warn">수정 1회가 {fix.outcome === "failed" ? "실패" : fix.outcome === "stopped" ? "중지" : "서버 종료로 중단"}됐다{fix.error ? `: ${fix.error}` : ""}. 후보 a는 그대로 쓸 수 있다.</p>}
      {hasB && fixUnchanged(view.exec) && <p className="warn">수정 1회가 변경 없이 끝났습니다 — 후보 b는 a와 같고, a의 테스트는 실패했습니다.</p>}
    </>
  );
  if (!data) return <section className="changes-panel">{tabs}{fixNote}<p>{error ?? "변경 내용을 불러오는 중…"}</p></section>;
  const { review } = data;
  const noFindings = review.status === "ok" && review.findings.length === 0;
  const testing = !!view.exec?.checkRun;
  // 테스트 실행 중에도 화면 status는 running(중지 버튼): 적용 대상 판정은 테스트를 빼고 본다
  const canApply = (view.status === "done" || testing) && !data.discarded && !data.partial;
  return (
    <section className="changes-panel" aria-labelledby="changes-title">
      {tabs}
      {fixNote}
      <h2 id="changes-title">🧾 변경 {data.files.length}개{data.partial ? " · 부분 diff (구현이 끝나지 않음)" : ""}{data.discarded ? " · 사본 폐기됨" : ""}</h2>
      {data.sourceWarning && <p className="warn">⚠️ {data.sourceWarning} — 적용 미리보기에서 충돌을 확인하세요.</p>}
      {data.tampered && <p className="warn">⚠️ 고정 이후 사본이 바뀌었다. 아래 diff는 고정 시점 기준이다.</p>}
      <div className={`review review-${review.status}`}>
        <h3>{noFindings ? "리뷰 · 지적 없음" : REVIEW_LABEL[review.status]}</h3>
        {review.findings.length > 0 && (
          <ul>{review.findings.map((f, i) => <li key={i}><b className={`sev-${f.severity}`}>[{f.severity}]</b> <code>{f.file}:{f.line}</code> — {f.issue}</li>)}</ul>
        )}
        {review.unparsed.length > 0 && (review.status === "ok" || review.status === "partial") && <pre className="review-raw">{review.unparsed.join("\n")}</pre>}
        {review.text && review.status !== "ok" && review.status !== "partial" && <pre className="review-raw">{review.text}</pre>}
      </div>
      {!!data.patchSkipped?.length && (
        <details>
          <summary>changes.patch에 없는 변경 {data.patchSkipped.length}개</summary>
          <ul>{data.patchSkipped.map((s) => <li key={s.path}><code>{s.path}</code> — {s.reason}</li>)}</ul>
        </details>
      )}
      {canApply && <ChecksSection key={`checks-${candidate}`} sessionId={props.sessionId} view={view} candidate={candidate} changesHash={data.changesHash} onStarted={props.onCheckStarted} />}
      {(canApply || data.apply) && <ApplySection key={`apply-${candidate}`} sessionId={props.sessionId} data={data} candidate={candidate} canApply={canApply} />}
      <ul className="file-list">
        {data.files.map((f) => (
          <li key={f.path}>
            <details>
              <summary>
                <span className={`file-type file-${f.type}`} title={f.type}>{TYPE_MARK[f.type]}</span> <code>{f.path}</code>
                {f.outOfPlan && <span className="out-of-plan">계획 밖</span>}
              </summary>
              <pre className="diff">{f.diff}</pre>
            </details>
          </li>
        ))}
        {data.files.length === 0 && <li>변경 없음</li>}
      </ul>
      {ended && !data.discarded && (
        <button disabled={busy} onClick={discard}>사본 폐기</button>
      )}
      <p className="form-error" aria-live="polite">{error}</p>
    </section>
  );
}
