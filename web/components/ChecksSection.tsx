import { useEffect, useState } from "react";
import type { ChecksPreview } from "../../server/types.ts";
import { fetchCheckLog, fetchChecksPreview, startCheck, startFix, stopSession } from "../api.ts";
import type { SessionView } from "../sessionView.ts";

const OUTCOME_LABEL = {
  passed: "✅ 통과", failed: "❌ 실패", timeout: "⏱ 시간 초과", output_limit: "📜 출력 한도 초과", unavailable: "⚠️ 실행 불가", stopped: "⏹ 중지", interrupted: "⚠️ 서버 종료로 중단", signaled: "❌ 신호로 종료",
} as const;

const POLICY_HINT = "출력에 격리 정책 차단(EPERM)이 있습니다. 코드 결함이 아니라 정책 때문일 수 있습니다.";

/**
 * 격리 테스트 실행 (P3 PR2b): 서버가 sandbox-exec 안에서 루트 npm typecheck·test를 돌린다.
 * 실행 전 실제 스크립트 본문·pre/post 훅을 보여 주고, 화면에 보인 checkHash로만 시작한다(그 뒤 바뀌면 409).
 * 후보 a의 테스트가 실패했으면 수정 1회(P3 PR3) 버튼. initialPreview는 렌더 테스트용(정적 렌더는 effect가 안 돈다).
 */
export function ChecksSection(props: { sessionId: string; view: SessionView; candidate: "a" | "b"; changesHash: string; onStarted: () => Promise<void>; initialPreview?: ChecksPreview }) {
  const anyRun = props.view.exec?.checkRun; // 전역 한 자리: 다른 후보 실행 중에도 시작 버튼은 끈다
  const run = anyRun?.candidate === props.candidate ? anyRun : undefined;
  const [data, setData] = useState<ChecksPreview | null>(props.initialPreview ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<{ script: string; text: string; truncated: boolean } | null>(null);
  const [tick, setTick] = useState(0);
  // 실행 시작·끝·적용·되돌리기 때 다시 판정 (의존성 해시는 서버가 매번 다시 계산)
  useEffect(() => {
    let stale = false;
    fetchChecksPreview(props.sessionId, props.candidate).then((d) => !stale && setData(d), (e) => !stale && setError(e instanceof Error ? e.message : String(e)));
    return () => { stale = true; };
  }, [props.sessionId, props.candidate, props.view.exec?.applySeq, anyRun?.runId, tick]);

  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await f(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  if (!data) return <div className="checks-section"><h3>테스트 실행</h3><p>{error ?? "판정 중…"}</p></div>;
  const held = !!data.blocked && data.blocked.includes("중지를 눌러");
  const fix = props.candidate === "a" ? data.fix : undefined;
  const startFixing = () => act(async () => {
    const msg = `실패한 ${fix!.scripts.join(", ")} 출력 끝을 구현자에게 주고 후보 b를 만든다 (세션당 1회, a는 그대로 남는다).${fix!.policyHint ? `\n\n⚠️ ${POLICY_HINT}` : ""}\n계속할까?`;
    if (!confirm(msg)) return;
    await startFix(props.sessionId, props.changesHash);
    await props.onStarted();
  });
  return (
    <div className="checks-section">
      <h3>테스트 실행</h3>
      <p className="hint">서버가 격리된 일회용 사본에서 돌린다: 외부망·localhost·사본 밖 쓰기·홈 읽기 차단, {Math.round(data.limits.timeoutMs / 60000)}분, 출력 {Math.round(data.limits.outputBytes / 1024 / 1024)}MiB. 의존성은 설치하지 않는다.</p>
      {data.blocked && <p className="warn">⚠️ {data.blocked}</p>}
      {held && <button disabled={busy} onClick={() => act(async () => { await stopSession(props.sessionId); setTimeout(() => setTick((t) => t + 1), 1000); })}>정리 다시 시도</button>}
      {!data.deps.ok && (
        <>
          <p className="warn">의존성 때문에 테스트할 수 없다 (적용만 된다)</p>
          <ul>{data.deps.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
        </>
      )}
      {data.baselineChanged.length > 0 && (
        <details open>
          <summary className="warn">기준 변경 {data.baselineChanged.length}개 — 통과해도 기준 테스트 통과로 치지 않는다</summary>
          <ul>{data.baselineChanged.map((p) => <li key={p}><code>{p}</code></li>)}</ul>
        </details>
      )}
      {data.added.length > 0 && <p>테스트 추가 {data.added.length}개: {data.added.map((p) => <code key={p}>{p} </code>)}</p>}
      <p className="hint">기준 변경은 경로 규칙으로만 판정한다. 일반 소스 폴더의 테스트 헬퍼 변경은 놓칠 수 있다.</p>
      {data.scripts.length === 0 && <p>루트 package.json에 typecheck·test 스크립트가 없다.</p>}
      <ul className="check-scripts">
        {data.scripts.map((s) => {
          const last = data.latest[s.script];
          return (
            <li key={s.script}>
              <b>{s.script}</b>{" "}
              {run?.script === s.script ? <span>⏳ 실행 중…</span> : last && (
                <span>{OUTCOME_LABEL[last.outcome]}{last.exitCode !== undefined ? ` (종료 ${last.exitCode})` : ""}{last.signal ? ` (${last.signal})` : ""}{!last.cleanupOk ? " · 자손 정리 실패" : ""} · {(last.durationMs / 1000).toFixed(1)}초</span>
              )}
              <pre className="review-raw">{[s.pre && `# pre${s.script}\n${s.pre}`, `# ${s.script}\n${s.body}`, s.post && `# post${s.script}\n${s.post}`].filter(Boolean).join("\n")}</pre>
              <button disabled={busy || !!anyRun || !!data.blocked || !s.checkHash} onClick={() => act(async () => { await startCheck(props.sessionId, { script: s.script, checkHash: s.checkHash!, candidate: props.candidate }); setLog(null); await props.onStarted(); })}>위 명령을 실행</button>
              {run?.script !== s.script && last?.policyHint && <p className="warn">⚠️ {POLICY_HINT}</p>}
              {last && <button disabled={busy} onClick={() => act(async () => { const l = await fetchCheckLog(props.sessionId, last.runId); setLog({ script: s.script, text: l.text, truncated: l.truncated }); })}>출력 보기</button>}
            </li>
          );
        })}
      </ul>
      {fix?.eligible && (
        <div className="fix-once">
          <button disabled={busy || !!anyRun || !!data.blocked} onClick={startFixing}>실패 고치기 (1회)</button>
          {fix.policyHint && <p className="warn">⚠️ {POLICY_HINT}</p>}
        </div>
      )}
      {fix && !fix.eligible && fix.reason && fix.scripts.length > 0 && <p className="hint">수정 1회 불가: {fix.reason}</p>}
      {log && (
        <details open>
          <summary>{log.script} 출력{log.truncated ? " (끝 32KB)" : ""}</summary>
          <pre className="diff">{log.text || "(출력 없음)"}</pre>
        </details>
      )}
      <p className="form-error" aria-live="polite">{error}</p>
    </div>
  );
}
