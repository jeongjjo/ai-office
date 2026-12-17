import { SafeMarkdown } from "./SafeMarkdown.tsx";
import type { SessionView } from "../sessionView.ts";
import { STATUS_LABELS } from "../labels.ts";

export function ResultCard({ view }: { view: SessionView }) {
  const ended = view.status === "failed" || view.status === "stopped" || view.status === "interrupted";
  const banner = ended && (
    <div className={`banner banner-${view.status}`}>
      세션 {STATUS_LABELS[view.status as keyof typeof STATUS_LABELS]}{view.error ? `: ${view.error}` : ""}
    </div>
  );
  // 후속 구간이 실패/중지되거나 진행 중이어도 직전 결론은 계속 보여준다
  if (!view.result) return banner || null;
  const result = view.result;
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
      <div className="result-head">
        <b>{view.status === "running" ? "📄 직전 결론" : "📄 최종 결론"}</b>
        <button onClick={() => navigator.clipboard.writeText(result)}>복사</button>
        <button onClick={download}>.md 다운로드</button>
      </div>
      <SafeMarkdown>{result}</SafeMarkdown>
    </div>
    </>
  );
}
