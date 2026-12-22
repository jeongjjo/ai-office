import { useState } from "react";
import { MarkdownCard } from "./MarkdownCard.tsx";
import type { RetryMode } from "../../server/orchestrator/retry.ts";
import type { SessionView } from "../sessionView.ts";
import { STATUS_LABELS } from "../labels.ts";

export function ResultCard({ view, onRetry, retryDisabled }: {
  view: SessionView;
  /** 실패·중단 세션 재시도 (끊긴 발언부터 / 여기까지로 결론) */
  onRetry?: (mode: RetryMode) => Promise<void>;
  retryDisabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null); // null = 최신 결론 (새 결론이 오면 따라감)
  const ended = view.status === "failed" || view.status === "stopped" || view.status === "interrupted";
  // 사용자가 직접 중지한 세션은 후속 질문으로 이어간다 (재시도는 끊김·서버 중단만)
  const retryable = !!onRetry && (view.status === "failed" || view.status === "interrupted");
  const retry = async (mode: RetryMode) => {
    setBusy(true);
    setRetryError(null);
    try {
      await onRetry!(mode);
    } catch (e) {
      setRetryError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const banner = ended && (
    <div className={`banner banner-${view.status}`}>
      <div>세션 {STATUS_LABELS[view.status as keyof typeof STATUS_LABELS]}{view.error ? `: ${view.error}` : ""}</div>
      {retryable && (
        <div className="retry-actions">
          <button type="button" className="primary" disabled={busy || retryDisabled} onClick={() => retry("resume")}>끊긴 발언부터 재시도</button>
          <button type="button" disabled={busy || retryDisabled} onClick={() => retry("conclude")}>여기까지로 결론</button>
          {retryDisabled && <small>다른 세션 진행 중</small>}
        </div>
      )}
      {retryError && <p className="retry-error">{retryError}</p>}
    </div>
  );
  // 후속 구간이 실패/중지되거나 진행 중이어도 직전 결론은 계속 보여준다
  if (!view.result) return banner || null;
  const results = view.results?.length ? view.results : [view.result];
  const latest = results.length - 1;
  const idx = picked !== null && picked < latest ? picked : latest;
  const result = results[idx]!;
  const download = () => {
    const name = `${view.topic.slice(0, 30).replace(/[\\/:*?"<>|\n]/g, "_") || "결론"}.md`;
    const url = URL.createObjectURL(new Blob([result], { type: "text/markdown" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <>
    {banner}
    <div className="result-card">
      {results.length > 1 && (
        <div className="result-tabs" role="group" aria-label="결론 선택">
          {results.map((_, i) => (
            <button key={i} type="button" aria-pressed={i === idx} onClick={() => setPicked(i === latest ? null : i)}>
              결론 {i + 1}{i === latest ? " (최신)" : ""}
            </button>
          ))}
        </div>
      )}
      <MarkdownCard key={idx} result text={result}>
        <b>{idx < latest ? `📄 결론 ${idx + 1}` : view.status === "running" || view.resultStale ? "📄 직전 결론" : "📄 최종 결론"}</b>
        <button onClick={download}>.md 다운로드</button>
      </MarkdownCard>
    </div>
    </>
  );
}
