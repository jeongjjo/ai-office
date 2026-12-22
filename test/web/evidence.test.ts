import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SafeMarkdown } from "../../web/components/SafeMarkdown.tsx";
import { EvidenceContext, EvidenceProvider, EvidenceView, evidenceEnabled, vscodeUrl } from "../../web/components/Evidence.tsx";
import type { SessionMeta } from "../../server/types.ts";

const md = (text: string) => createElement(SafeMarkdown, null, text);
const withOpen = (text: string) => renderToStaticMarkup(createElement(EvidenceContext.Provider, { value: () => {} }, md(text)));

describe("근거 링크 표시", () => {
  it("provider가 없으면 인라인 코드는 그냥 코드", () => {
    const html = renderToStaticMarkup(md("근거 `a.ts:3`"));
    expect(html).not.toContain("<button");
    expect(html).toContain("<code>a.ts:3</code>");
  });

  it("열기 함수가 있으면 경로 모양 인라인 코드를 버튼으로", () => {
    const html = withOpen("근거 `a.ts:3`");
    expect(html).toContain('<button type="button" class="evidence-link"><code>a.ts:3</code></button>');
  });

  it("코드 블록과 속성 접근은 링크로 만들지 않는다", () => {
    expect(withOpen("```\na.ts:3\n```")).not.toContain("evidence-link");
    expect(withOpen("```ts\na.ts:3\n```")).not.toContain("evidence-link");
    expect(withOpen("`e.topic`")).not.toContain("<button");
  });

  it("참고 폴더 없는 세션(enabled=false)은 링크 없음", () => {
    const html = renderToStaticMarkup(createElement(EvidenceProvider, { sessionId: "s", enabled: false, children: md("`a.ts:3`") }));
    expect(html).not.toContain("<button");
  });
});

describe("코드 블록 복사", () => {
  it("블록 코드에만 복사 버튼", () => {
    expect(renderToStaticMarkup(md("```text\n프롬프트\n```"))).toContain('class="code-copy"');
    expect(renderToStaticMarkup(md("인라인 `x`"))).not.toContain("code-copy");
  });
});

describe("EvidenceView", () => {
  it("강조 줄 표시, 파일 내용은 텍스트로만", () => {
    const html = renderToStaticMarkup(createElement(EvidenceView, {
      snippet: { absPath: "/r/a.ts", relPath: "a.ts", totalLines: 11, from: 9, start: 10, end: 10, lines: ["a", "<script>x</script>", "![i](http://evil.example/x)"] },
    }));
    expect(html).toContain('<span class="hl"><span class="ln">10</span>&lt;script&gt;x&lt;/script&gt;');
    expect(html.match(/class="hl"/g)).toHaveLength(1);
    expect(html).toContain('<span class="ln">9</span>a');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
  });

  it("VS Code URL은 경로를 인코딩한다", () => {
    expect(vscodeUrl("/Users/x/한글 폴더/a.ts", 12)).toBe("vscode://file/Users/x/%ED%95%9C%EA%B8%80%20%ED%8F%B4%EB%8D%94/a.ts:12");
    expect(vscodeUrl("/r/a.ts")).toBe("vscode://file/r/a.ts:1");
  });
});

describe("evidenceEnabled", () => {
  const base: SessionMeta = { id: "s", topic: "t", participants: [], rounds: 1, status: "done", createdAt: "" };
  it("참고 폴더와 시작 때 고정값이 모두 있어야 링크를 켠다", () => {
    expect(evidenceEnabled({ ...base, referenceDir: "/r", referencePin: { realPath: "/r", dev: 1, ino: 2 } })).toBe(true);
  });
  it("고정값 없는 옛 세션·참고 폴더 없는 세션·목록에 아직 없는 세션은 끈다", () => {
    expect(evidenceEnabled({ ...base, referenceDir: "/r" })).toBe(false);
    expect(evidenceEnabled(base)).toBe(false);
    expect(evidenceEnabled(undefined)).toBe(false);
  });
});
