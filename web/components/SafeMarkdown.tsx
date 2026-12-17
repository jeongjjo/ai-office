import remarkGfm from "remark-gfm";
import Markdown, { type Components } from "react-markdown";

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
};

export function SafeMarkdown({ children }: { children: string }) {
  return <Markdown remarkPlugins={[remarkGfm]} components={components}>{children}</Markdown>;
}
