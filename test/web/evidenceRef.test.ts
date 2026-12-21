import { describe, expect, it } from "vitest";
import { parseEvidenceRef } from "../../web/evidenceRef.ts";

describe("parseEvidenceRef", () => {
  it.each([
    ["server/agents/codexCli.ts:23-24", { path: "server/agents/codexCli.ts", start: 23, end: 24 }],
    ["CHANGELOG.md:8", { path: "CHANGELOG.md", start: 8 }],
    ["package.json", { path: "package.json" }],
    ["/Users/x/한글/a.ts:3", { path: "/Users/x/한글/a.ts", start: 3 }],
    [".env", { path: ".env" }],
    ["docs/README", { path: "docs/README" }],
    ["ChatLog.tsx", { path: "ChatLog.tsx" }],
    ["@types/node", { path: "@types/node" }], // 슬래시 있으면 링크: 허용하는 오탐
  ])("링크: %s", (code, ref) => {
    expect(parseEvidenceRef(code)).toEqual(ref);
  });

  it.each([
    "/Users/x/한글 폴더/a.ts:3",
    "0.169",
    "MAX_TOPIC_LENGTH",
    "foo()",
    "npm run typecheck",
    "https://a.com/x.ts",
    "e.topic",
    "store.finish",
    "view.referenceDir",
    "web/components/",
    "a.ts:0",
    "a.ts:5-3",
    "a.ts:23:5",
    'text_delta{text:""}',
    "--disable",
    "",
  ])("링크 아님: %s", (code) => {
    expect(parseEvidenceRef(code)).toBeNull();
  });
});
