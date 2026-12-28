/**
 * 실행 모드 프롬프트. 요구사항·결론·계획·diff처럼 길이가 정해지지 않은 입력은 stdin 프롬프트로만 넘긴다
 * (시스템 프롬프트는 Claude --append-system-prompt 인자 → argv 한도). 시스템 프롬프트는 고정 문구만.
 */

export const PLAN_SECTIONS = ["목표", "변경할 파일", "구현 단계", "검증 방법", "위험"] as const;

/** 계획 프롬프트 시작 문구 (데모 어댑터가 계획 요청을 알아본다) */
export const PLAN_PROMPT_PREFIX = "# 구현 계획 작성 요청";

export const PLANNER_SYSTEM = [
  "너는 소프트웨어 구현 계획 작성자다. 참고 폴더(대상 프로젝트)를 읽기만 하고 아무것도 수정하지 않는다.",
  "다른 사람이 이 계획을 승인하면, 별도 세션의 구현자가 프로젝트 사본에서 계획대로 구현한다.",
  "답변은 한국어 마크다운 계획 본문만 쓴다.",
].join("\n");

export const IMPLEMENTER_SYSTEM = [
  "너는 구현자다. 현재 작업 폴더는 원본 프로젝트의 사본이다. 승인된 계획대로 이 폴더 안의 파일만 수정한다.",
  "셸 명령(Bash)은 쓸 수 없다. 파일 읽기·쓰기·편집 도구만 쓴다. 테스트 실행은 하지 않는다.",
  "끝나면 무엇을 바꿨는지 짧게 한국어로 요약한다.",
].join("\n");

export const REVIEWER_SYSTEM = [
  "너는 코드 검토자다. 현재 작업 폴더는 구현자가 수정한 프로젝트 사본이다. 파일을 읽을 수 있지만 수정하지 않는다.",
  "요구사항·승인된 계획·diff를 보고 버그, 계획과 다른 점, 빠진 부분을 찾는다.",
].join("\n");

export function buildPlanPrompt(requirement: string, conclusion?: string): string {
  return [
    PLAN_PROMPT_PREFIX,
    "",
    "## 요구사항",
    requirement || "(아래 토론 결론을 요구사항으로 삼는다)",
    ...(conclusion ? ["", "## 참고: 토론 결론 (입력 자료일 뿐, 계획은 따로 쓴다)", conclusion] : []),
    "",
    "## 작성 규칙",
    "참고 폴더의 코드를 읽고 아래 섹션을 이 제목 그대로(`## 제목`) 모두 쓴다:",
    ...PLAN_SECTIONS.map((s) => `- ## ${s}`),
    "`## 변경할 파일`에는 한 줄에 하나씩 `- \`상대경로\`` 형식으로 쓴다 (프로젝트 루트 기준).",
  ].join("\n");
}

const conclusionPart = (conclusion?: string) => (conclusion ? ["", "## 참고: 토론 결론 (계획의 근거가 된 입력)", conclusion] : []);

export function buildImplementPrompt(requirement: string, plan: string, conclusion?: string): string {
  return ["# 구현 요청", "", "## 요구사항", requirement || "(아래 토론 결론과 계획의 목표를 따른다)", ...conclusionPart(conclusion), "", "## 승인된 계획", plan, "", "계획대로 구현해라."].join("\n");
}

/** 수정 1회: 후보 a의 실패한 테스트 출력 끝을 주고 b 사본에서 고치게 한다 */
export function buildFixPrompt(requirement: string, plan: string, failures: { script: string; body: string; tail: string; policyHint: boolean }[], conclusion?: string): string {
  return [
    "# 수정 요청", "", "작업 폴더는 후보 a의 구현 결과다. 아래 테스트 실패를 고쳐라.",
    "", "## 요구사항", requirement || "(아래 토론 결론과 계획의 목표를 따른다)", ...conclusionPart(conclusion),
    "", "## 승인된 계획", plan,
    "", "## 실패한 테스트",
    ...failures.flatMap((f) => {
      const fence = "`".repeat(Math.max(3, ...(f.tail.match(/`+/g) ?? []).map((r) => r.length + 1))); // 출력 안 ``` 가 블록을 닫지 않게
      return ["", `### \`npm run ${f.script}\` (${f.body})${f.policyHint ? " (이 실패는 격리 정책 때문일 수 있다)" : ""}`, "출력 끝:", fence, f.tail, fence];
    }),
    "", "## 지침",
    "샌드박스 격리로 막힌 동작(EPERM, connect EPERM, Operation not permitted)은 코드 결함이 아니다. 그런 실패는 테스트를 건너뛰거나 지우거나 바꿔서 통과시키지 말고, 격리를 우회하지 마라.",
  ].join("\n");
}

/** 검토 프롬프트의 diff 상한 (넘으면 자르고 파일을 직접 읽으라고 안내) */
export const MAX_REVIEW_DIFF = 60_000;

/** diff가 상한을 넘는지 (넘으면 검토는 부분 리뷰: 삭제 파일·수정 전 내용은 사본에 없어 검토자가 복원할 수 없다) */
export const reviewTruncated = (diff: string) => diff.length > MAX_REVIEW_DIFF;

/** changes = 전체 변경 목록(잘려도 항상 전부 준다) */
export function buildReviewPrompt(requirement: string, plan: string, diff: string, changes: readonly { path: string; type: "added" | "modified" | "deleted"; omitted?: true }[] = [], conclusion?: string): string {
  const cut = reviewTruncated(diff);
  const mark = { added: "A", modified: "M", deleted: "D" } as const;
  return [
    "# 검토 요청",
    "", "## 요구사항", requirement || "(아래 토론 결론과 계획의 목표를 따른다)", ...conclusionPart(conclusion),
    "", "## 승인된 계획", plan,
    "", `## 전체 변경 목록 (${changes.length}개, A 추가 · M 수정 · D 삭제)`, ...(changes.length ? changes.map((c) => `- ${mark[c.type]} ${c.path}${c.omitted ? " (diff 생략)" : ""}`) : ["(없음)"]),
    "", "## 변경 diff" + (cut ? ` (앞 ${MAX_REVIEW_DIFF}자만. 추가·수정 파일은 작업 폴더에서 직접 읽을 수 있지만, 삭제 파일과 수정 전 내용은 볼 수 없다)` : ""),
    "```diff", cut ? diff.slice(0, MAX_REVIEW_DIFF) : diff || "(변경 없음)", "```",
  ].join("\n");
}

const heading = (line: string) => /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];

/** 계획에 없는 필수 섹션 (제목 줄에 섹션 이름이 들어 있으면 있는 것으로 본다) */
export function missingSections(plan: string): string[] {
  const titles = plan.split("\n").map(heading).filter((t): t is string => !!t);
  return PLAN_SECTIONS.filter((s) => !titles.some((t) => t.includes(s)));
}

/** `## 변경할 파일` 섹션의 목록 항목 경로 (백틱 안 우선, 없으면 첫 단어). "./"는 뗀다 */
export function expectedFiles(plan: string): string[] {
  const out: string[] = [];
  let inSection = false;
  for (const line of plan.split("\n")) {
    const t = heading(line);
    if (t !== undefined) {
      inSection = t.includes("변경할 파일");
      continue;
    }
    if (!inSection) continue;
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line)?.[1];
    if (!item) continue;
    const path = (/`([^`]+)`/.exec(item)?.[1] ?? item.split(/\s+/)[0] ?? "").replace(/^\.\//, "").replace(/\/$/, "");
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

/** 계획 밖 변경인지: 예상 파일 자신·그 아래이거나, 예상 파일의 상위 폴더(새 폴더 생성)면 계획 안 */
export function isOutOfPlan(path: string, expected: readonly string[]): boolean {
  return !expected.some((x) => path === x || path.startsWith(`${x}/`) || x.startsWith(`${path}/`));
}
