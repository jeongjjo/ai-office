# 포트폴리오 문서 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 이력서 토이 프로젝트 항목과 사례별 면접 대비 내용을 담은 `docs/portfolio.md` 하나를 만든다.

**Architecture:** 코드 변경 없음. 문서 1개 + CHANGELOG 항목. 모든 사실은 아래 출처에서 옮겨 적는다.

**Tech Stack:** Markdown (한국어)

**Spec:** `docs/superpowers/specs/2026-12-28-portfolio-design.md`

## Global Constraints

- 한국어, 기록에 있는 사실만(출처: `CHANGELOG.md`, `CLAUDE.md` Gotchas, 코드·테스트 파일)
- 맨 앞 개발 방식 한 줄: "Claude Code·Codex로 개발, 설계 결정과 검증 기준은 직접"
- 기술 스택: TypeScript, Node.js, Fastify, React, Vite, Vitest, Claude Code CLI·Codex CLI(headless)
- 사례 3개만(비용 4배, env 유출, 근거 링크 TOCTOU). 블로그·증거 파일·저장소 공개 없음

## Review Focus

- 수치가 출처와 다름 → 32K→7K(약 1/4)는 `CHANGELOG.md` "Claude headless 실행 시 사용자 설정 격리" 그대로
- "막았다"를 과장 → 각 사례 "한계" 칸에 출처의 한계를 그대로(env: 인증 프록시는 CLI 설정으로, TOCTOU: 비macOS 501·클릭마다 프로세스 1개)
- 면접관이 저장소를 못 봄 → 이력서 줄은 파일명 없이도 읽혀야 함(파일명은 대비 문서에만)

---

### Task 1: `docs/portfolio.md` 작성

**Files:**
- Create: `docs/portfolio.md`
- Modify: `CHANGELOG.md` (2026-12-28 섹션 `### 문서` 아래 항목 추가, 섹션 없으면 생성), `docs/handoff.md` (§2 끝 한 줄)

**출처 (사례별):**
1. 비용 4배: `CHANGELOG.md` "Claude headless 실행 시 사용자 설정 격리", CLAUDE.md Gotcha "Claude headless는 `--setting-sources project`…", `server/agents/` Claude 어댑터 공통 인자
2. env 유출: `CHANGELOG.md` 326행 부근(토론 모드 권한 보강)·329행 부근(프록시 인증정보), CLAUDE.md Gotcha "CLI 자식 프로세스 env…", `server/agents/env.ts`, `scripts/probe-discuss.ts`
3. TOCTOU: `CHANGELOG.md` 312행 부근(근거 링크, 리뷰 1~5차), CLAUDE.md Gotcha "근거 링크 API…", `server/evidence.ts`, `test/server/evidenceRace.test.ts`

- [ ] **Step 1: 문서 작성** — 구조: 개발 방식 한 줄 → 이력서 항목(한 줄 소개·기술 스택·사례 3줄, 각 줄 "문제 → 조치 → 결과") → 사례별 섹션(증상 / 실측 방법 / 원인 / 조치 / 한계 / 예상 질문 2~3개와 답)
- [ ] **Step 2: 사실 대조** — 문서의 수치·플래그·파일명·함수명을 출처에서 grep으로 하나씩 확인. 예: `grep -n "32K\|7K" CHANGELOG.md`, `grep -n "O_NOFOLLOW_ANY\|referencePin" server/evidence.ts`, `ls server/agents/env.ts test/server/evidenceRace.test.ts`. 기대: 모두 일치
- [ ] **Step 3: CHANGELOG·handoff 갱신**
- [ ] **Step 4: 커밋** (main 직접 커밋은 사용자 확인 후, 또는 `docs/portfolio` 브랜치)

```bash
git add docs/portfolio.md docs/superpowers/specs/2026-12-28-portfolio-design.md docs/superpowers/plans/2026-12-28-portfolio.md CHANGELOG.md docs/handoff.md
git commit -m "[docs] 포트폴리오(이력서 토이 프로젝트) 문서 추가"
```
