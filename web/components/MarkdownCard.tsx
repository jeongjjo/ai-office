import { useRef, useState, type ReactNode } from "react";
import { SafeMarkdown } from "./SafeMarkdown.tsx";

export function MarkdownCard({ text, children, result = false }: {
  text: string;
  children: ReactNode;
  result?: boolean;
}) {
  const [raw, setRaw] = useState(false);
  const [feedback, setFeedback] = useState("");
  const menu = useRef<HTMLDetailsElement>(null);
  function close() {
    if (!menu.current) return;
    menu.current.open = false;
    menu.current.querySelector("summary")?.focus({ preventScroll: true });
  }
  async function copy() {
    close();
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("복사 완료");
    } catch {
      setFeedback("복사 실패 · 원문을 직접 선택해 주세요");
    }
  }
  return (
    <>
      <div className={result ? "result-head" : "msg-head"}>
        {children}
        {text && (
          <details ref={menu} className="actions"
            onToggle={(e) => { if (e.currentTarget.open) setFeedback(""); }}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
            }}
            onKeyDown={(e) => { if (e.key === "Escape") close(); }}>
            <summary aria-label={result ? "결론 메뉴" : "발언 메뉴"}>•••</summary>
            <div>
              <button onClick={() => { setRaw(!raw); close(); }}>{raw ? "서식 보기" : "원문 보기"}</button>
              <button onClick={copy}>원문 복사</button>
            </div>
          </details>
        )}
      </div>
      <div role="status" className="copy-status">{feedback}</div>
      {text && (raw ? <pre className="raw">{text}</pre> : <SafeMarkdown>{text}</SafeMarkdown>)}
    </>
  );
}
