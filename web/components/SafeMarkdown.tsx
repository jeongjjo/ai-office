import { useContext } from "react";
import remarkGfm from "remark-gfm";
import Markdown, { type Components } from "react-markdown";
import { EvidenceContext } from "./Evidence.tsx";
import { parseEvidenceRef } from "../evidenceRef.ts";

/** 인라인 코드가 근거 경로 모양이면(참고 폴더 세션 한정) 클릭해 조각을 여는 버튼으로 */
function Code({ className, children }: { className?: string; children?: React.ReactNode }) {
  const open = useContext(EvidenceContext);
  // react-markdown 블록 코드는 언어 클래스가 있거나 끝 개행을 가진다 → 둘 다 없을 때만 인라인
  const ref = open && typeof children === "string" && !className?.includes("language-") && !children.includes("\n") ? parseEvidenceRef(children) : null;
  if (!open || !ref) return <code className={className}>{children}</code>;
  return (
    <button type="button" className="evidence-link" onClick={() => open(ref)}>
      <code>{children}</code>
    </button>
  );
}

/**
 * AI 출력용 마크다운. 이미지는 렌더링하지 않는다: 웹 검색 등에 영향받은 에이전트가 참고 폴더 내용을
 * 외부 이미지 URL에 담으면 브라우저가 클릭 없이 요청해 데이터가 새어 나간다. 대체 텍스트만 보여준다.
 */
const components: Components = {
  table: ({ children }) => (
    <div className="table-scroll" role="region" aria-label="표" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  img: ({ alt }) => <span className="img-blocked">[이미지: {alt || "설명 없음"}]</span>,
  code: ({ className, children }) => <Code className={className}>{children}</Code>,
};

export function SafeMarkdown({ children }: { children: string }) {
  return <Markdown remarkPlugins={[remarkGfm]} components={components}>{children}</Markdown>;
}
