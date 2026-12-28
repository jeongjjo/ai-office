import { describe, expect, it } from "vitest";
import { buildFixPrompt, buildReviewPrompt, expectedFiles, isOutOfPlan, MAX_REVIEW_DIFF, missingSections } from "../../server/execution/prompts.ts";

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

describe("수정 프롬프트 (P3 PR3)", () => {
  it("실패 스크립트·출력 끝·격리 지침·정책 힌트", () => {
    const p = buildFixPrompt("요구", "계획", [
      { script: "test", body: "vitest run", tail: "AssertionError: 1 != 2", policyHint: false },
      { script: "typecheck", body: "tsc", tail: "connect EPERM", policyHint: true },
    ], "결론");
    for (const s of ["# 수정 요청", "작업 폴더는 후보 a의 구현 결과다", "`npm run test` (vitest run)", "`npm run typecheck` (tsc)", "```\nAssertionError: 1 != 2\n```", "요구", "계획", "결론",
      "샌드박스 격리로 막힌 동작(EPERM, connect EPERM, Operation not permitted)은 코드 결함이 아니다. 그런 실패는 테스트를 건너뛰거나 지우거나 바꿔서 통과시키지 말고, 격리를 우회하지 마라."]) expect(p).toContain(s);
    expect(p.split("(이 실패는 격리 정책 때문일 수 있다)").length).toBe(2); // 힌트 있는 실패에만
    expect(p.indexOf("(이 실패는 격리 정책 때문일 수 있다)")).toBeGreaterThan(p.indexOf("`npm run typecheck`"));
  });
  it("출력 끝에 ``` 가 있으면 더 긴 fence로 감싼다", () => {
    const p = buildFixPrompt("요구", "계획", [{ script: "test", body: "vitest run", tail: "a\n```js\nx\n```\nb", policyHint: false }]);
    expect(p).toContain("````\na\n```js\nx\n```\nb\n````");
  });
});
