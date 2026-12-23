import { describe, expect, it } from "vitest";
import { buildReviewPrompt, expectedFiles, isOutOfPlan, MAX_REVIEW_DIFF, missingSections } from "../../server/execution/prompts.ts";

describe("실행 프롬프트 파싱", () => {
  it("누락 섹션과 예상 파일 (백틱·첫 단어·./ 제거, 다른 섹션 무시)", () => {
    const plan = "## 목표\nx\n## 변경할 파일\n- `./src/a.ts` 수정\n- lib/b.ts — 추가\n1. `web/`\n## 구현 단계\n- `not/this.ts`\n";
    expect(missingSections(plan)).toEqual(["검증 방법", "위험"]);
    expect(expectedFiles(plan)).toEqual(["src/a.ts", "lib/b.ts", "web"]);
  });
  it("계획 밖 판정: 예상 경로 자신·아래·새 상위 폴더는 안", () => {
    const ex = ["src/a.ts", "web"];
    expect(isOutOfPlan("src/a.ts", ex)).toBe(false);
    expect(isOutOfPlan("src", ex)).toBe(false);
    expect(isOutOfPlan("web/x.tsx", ex)).toBe(false);
    expect(isOutOfPlan("src/a.tsx", ex)).toBe(true);
    expect(isOutOfPlan("webx", ex)).toBe(true);
  });
  it("검토 프롬프트 diff 상한", () => {
    const p = buildReviewPrompt("r", "p", "+".repeat(MAX_REVIEW_DIFF + 10), [{ path: "gone.ts", type: "deleted" }]);
    expect(p).toContain("삭제 파일과 수정 전 내용은 볼 수 없다");
    expect(p).toContain("- D gone.ts"); // 잘려도 전체 변경 목록은 준다
    expect(p.length).toBeLessThan(MAX_REVIEW_DIFF + 500);
  });
});
