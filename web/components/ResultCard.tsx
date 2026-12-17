import Markdown from "react-markdown";
import type { SessionView } from "../sessionView.ts";
import { STATUS_LABELS } from "../labels.ts";

export function ResultCard({ view }: { view: SessionView }) {
  if (view.status === "failed" || view.status === "stopped" || view.status === "interrupted") {
    return (
      <div className={`banner banner-${view.status}`}>
        세션 {STATUS_LABELS[view.status]}{view.error ? `: ${view.error}` : ""}
      </div>
    );
  }
  if (view.status !== "done" || !view.result) return null;
  const result = view.result;
  const download = () => {
    const name = `${view.topic.slice(0, 30).replace(/[\\/:*?"<>|\n]/g, "_") || "결론"}.md`;
    const url = URL.createObjectURL(new Blob([result], { type: "text/markdown" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: name });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="result-card">
      <div className="result-head">
        <b>📄 최종 결론</b>
        <button onClick={() => navigator.clipboard.writeText(result)}>복사</button>
        <button onClick={download}>.md 다운로드</button>
      </div>
      <Markdown>{result}</Markdown>
    </div>
  );
}
