# 라운드마다 확인 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 라운드 옵션 "라운드마다 확인" — 라운드가 끝날 때마다 실행을 살려 둔 채 멈추고 계속 / 결론 / 지시 추가 후 계속을 고른다.

**Architecture:** `runSession`이 라운드 끝에서 `round_pause` 이벤트를 내고 `waitAtRoundEnd(round)`를 abort와 경쟁시켜 기다린다. `SessionManager`가 그 Promise의 resolve를 `Running.paused`에 쥐고 `nextRound`·`conclude`로 푼다. 지시는 PR #8의 대기열 그대로(계속하면 다음 턴 직전 flush). 저장 형식은 새 플래그 `confirmEachRound` + rounds 50.

**Tech Stack:** TypeScript, Fastify, React, Vitest

**Spec:** `docs/superpowers/specs/2026-12-22-round-confirm-design.md`

## Global Constraints

- `confirmEachRound`는 `untilConsensus`·`unlimited`와 동시 지정 불가(400). rounds는 `UNLIMITED_ROUNDS`(50)로 저장.
- 멈춤은 `session_end`를 쓰지 않는다. 세션 상태는 running 그대로.
- 이벤트: `{ type: "round_pause"; round: number }`, `{ type: "round_resume"; round: number }`. 결론 선택은 기존 `rounds_end { reason: "user" }`.
- 라운드 머리 `[라운드 N · 라운드마다 확인]`, 상한 숨김, 수렴 지시(`CONVERGE_MARKER`) 없음, 합의 표시 지시 없음.
- 라우트 `POST /api/sessions/:id/next-round`, 메서드 `SessionManager.nextRound(id)` (`continue`는 후속 질문 이름).
- 검증: `npm run typecheck && npm test`. UI는 헤드리스 Edge로 렌더링 확인(모바일 창 500px).

## Review Focus

1. 마지막 발언 중 "지금 결론 내기"를 눌렀다 → 라운드 끝에서 멈추지 않고 바로 결론. → Task 2 테스트
2. 멈춤 중 중지 → 기다림이 풀리고 stopped, 실행 자리 해제. → Task 3 테스트
3. 멈춤 중 보낸 지시 → 계속 누르면 다음 라운드 첫 턴 직전에 저장·전달. → Task 2 테스트
4. 멈춤 중 서버 종료(`shutdown`) → interrupted, 재시도는 다음 라운드부터 다시 라운드마다 멈춤. → Task 3 테스트
5. 재접속(리플레이) 중 멈춤 판정 — 마지막 `round_pause` 뒤에 `round_resume`·`rounds_end`·`turn_start`·`session_end`·`retry_start`가 없을 때만 paused. → Task 4 테스트

---

### Task 1: 타입·입력 검증·프롬프트

**Files:**
- Modify: `server/types.ts`, `server/http.ts` (`parseRounds`), `server/orchestrator/prompts.ts`
- Test: `test/server/http.test.ts`, `test/orchestrator/prompts.test.ts`

**Interfaces:**
- Produces:
  - `SessionEvent`: `session_start`·`followup_start`에 `confirmEachRound?: true`; 새 `round_pause`·`round_resume`
  - `SessionMeta.confirmEachRound?: boolean`, `CreateSessionInput.confirmEachRound?: boolean`, `FollowupInput.confirmEachRound?: boolean`
  - `parseRounds` 반환 `{ rounds: number; untilConsensus?: true; confirmEachRound?: true } | string`
  - `buildTurnPrompt`·`buildIndependentPrompt`·`buildFallbackPrompt` 인자에 `confirmEachRound?: boolean`
  - `export const CONFIRM_LABEL = "라운드마다 확인"` (prompts.ts)

- [ ] **Step 1: 실패 테스트**
  - http: `"confirmEachRound: 새 세션·후속 질문 rounds 50 저장, untilConsensus/unlimited와 같이 오면 400, boolean 아니면 400"` (생성 후 `/api/sessions/:id` meta·session_start에 `confirmEachRound: true`, `rounds: 50`)
  - prompts: `"라운드마다 확인: 머리 '[라운드 3 · 라운드마다 확인]', 상한·수렴 지시·합의 지시 없음"` (`round: 3, totalRounds: 50, confirmEachRound: true` → `not.toContain("50")`, `not.toContain(CONVERGE_MARKER)`, `not.toContain("[합의")`); 독립·폴백 프롬프트도 같은 머리
- [ ] **Step 2:** `npx vitest run test/server/http.test.ts test/orchestrator/prompts.test.ts` → FAIL
- [ ] **Step 3:** 구현. `roundHeader`·`roundInstruction`에 confirm 분기(수렴 지시 생략). `SessionManager.start`는 meta에 `confirmEachRound` 저장(Task 3에서 launch로 전달).
- [ ] **Step 4:** PASS + `npm run typecheck` (sessionView 리듀서 비완전 → 임시 `case "round_pause": case "round_resume": return base;`, Task 4에서 교체)
- [ ] **Step 5:** 커밋 `[feat] 라운드마다 확인 입력·이벤트·프롬프트`

### Task 2: runSession 멈춤·재개

**Files:**
- Modify: `server/orchestrator/runSession.ts`
- Test: `test/orchestrator/runSession.test.ts` (새 `describe("runSession 라운드마다 확인")`), `test/orchestrator/independentRound.test.ts`

**Interfaces:**
- Consumes: Task 1 타입·프롬프트 인자
- Produces:
  - `RunSessionOptions.confirmEachRound?: boolean`
  - `RunSessionOptions.waitAtRoundEnd?: (round: number) => Promise<"continue" | "conclude">`
  - 동작: confirm이면 `rounds = UNLIMITED_ROUNDS`. 라운드가 끝나고 `local < rounds`이면: `shouldConclude()`가 참이면 `rounds_end user` → 결론; 아니면 `round_pause{round}` emit → `waitAtRoundEnd`와 abort 중 먼저 오는 것. abort면 `Stop("stopped")`, conclude면 `rounds_end{reason:"user", round}` → 결론, continue면 `round_resume{round}` → 다음 라운드. `local === rounds`면 `rounds_end{reason:"max"}`.
  - confirm인데 `waitAtRoundEnd`가 없으면 멈추지 않고 계속(테스트·데모 안전).

- [ ] **Step 1: 실패 테스트** (테스트용 `waitAtRoundEnd`는 호출 기록 + 미리 정한 응답 배열)
  - `"라운드마다 멈춤: R1 뒤 round_pause→continue→round_resume, R2 뒤 conclude → rounds_end user → 결론"` (이벤트 순서 단언, 턴 4개)
  - `"멈춤 중 abort → stopped, 결론 없음"` (wait가 영원히 안 풀리는 Promise)
  - `"마지막 발언 중 결론 요청 → 멈추지 않고 결론"` (`shouldConclude: () => b.calls.length > 0`, round_pause 없음)
  - `"멈춤 중 넣은 지시: 계속하면 R2 첫 턴 직전 directive, R2 프롬프트에 포함"` (wait 안에서 큐에 push 후 continue)
  - `"상한(50) 라운드 뒤엔 멈추지 않고 rounds_end max"` — 2슬롯·FakeAgent 즉시 응답·항상 continue로 끝까지 돌려 `round_pause` 49개, 마지막이 `rounds_end{reason:"max", round:50}` → 결론
  - `"재시도(plan.confirmEachRound): 다음 라운드부터 이어서 다시 멈춤"`
  - independentRound: `"독립 1라운드 뒤에도 멈춘다 (두 발언 끝난 뒤 round_pause)"`
- [ ] **Step 2:** `npx vitest run test/orchestrator` → FAIL
- [ ] **Step 3:** 구현. 라운드 끝 처리를 `afterRound(round, local): Promise<"next" | "conclude">` 하나로 모아 독립·순차 두 경로가 같이 부른다. 합의 판정(`untilConsensus`)과는 상호 배타(Task 1 검증).
- [ ] **Step 4:** PASS
- [ ] **Step 5:** 커밋 `[feat] 라운드 끝 멈춤·재개`

### Task 3: SessionManager·재시도·HTTP

**Files:**
- Modify: `server/sessionManager.ts`, `server/orchestrator/retry.ts`, `server/http.ts`
- Test: `test/server/sessionManager.test.ts`, `test/orchestrator/retry.test.ts`, `test/server/http.test.ts`

**Interfaces:**
- Consumes: Task 2 옵션
- Produces:
  - `RetryPlan.confirmEachRound?: true` (`session_start`·`followup_start`의 플래그를 싣는다)
  - `Running.paused: ((action: "continue" | "conclude") => void) | null`
  - `SessionManager.nextRound(id: string): boolean` — 그 세션이 멈춤 중이면 continue로 풀고 true
  - `SessionManager.conclude(id)`: 기존 플래그 + 멈춤 중이면 conclude로 푼다
  - `POST /api/sessions/:id/next-round` → 200 `{ ok: true }` / 409
  - `launch`가 `confirmEachRound`(start: input, followup: input, retry: plan)와 `waitAtRoundEnd`를 넘긴다

- [ ] **Step 1: 실패 테스트**
  - retry: `"confirmEachRound 구간: 라운드 경계에서 끊기면 다음 라운드 첫 참가자부터, plan에 confirmEachRound"`; `"멈춤 후 결론 선택(rounds_end user) 뒤 끊기면 결론만"`
  - sessionManager: `"nextRound: 멈춤 중이면 true로 다음 라운드, 아니면 false"`; `"멈춤 중 conclude → 결론 후 done"`; `"멈춤 중 stop → stopped·자리 해제"`; `"멈춤 중 shutdown → interrupted, retry하면 R2부터 다시 멈춤"`; `"멈춤 중 지시 접수(addDirective 1), 계속하면 R2 첫 턴에 전달"`
  - http: `"next-round: 없는 세션·멈춤 아님 409, 멈춤 중 200"`
- [ ] **Step 2:** `npx vitest run test/server test/orchestrator/retry.test.ts` → FAIL
- [ ] **Step 3:** 구현. `waitAtRoundEnd: () => new Promise((res) => { run.paused = (a) => { run.paused = null; res(a); }; })`. 이미 `concludeRequested`면 바로 conclude로 resolve. `release`·`shutdown`은 abort로 runSession이 정리하므로 `paused`를 따로 풀 필요 없음(단, `release`에서 `paused = null`).
- [ ] **Step 4:** PASS
- [ ] **Step 5:** 커밋 `[feat] 라운드 멈춤 재개 API·재시도`

### Task 4: 화면

**Files:**
- Modify: `web/components/RoundsSelect.tsx`, `web/api.ts`, `web/sessionView.ts`, `web/components/ChatLog.tsx`, `web/components/StatusBar.tsx`, `web/components/DirectiveForm.tsx`, `web/App.tsx`, `web/styles.css`
- Test: `test/web/sessionView.test.ts`, `test/web/render.test.ts`, (RoundsSelect 테스트가 있으면 그 파일, 없으면 `test/web/roundsSelect.test.ts` 생성)

**Interfaces:**
- Consumes: Task 1 이벤트, Task 3 API
- Produces:
  - `RoundsChoice`에 `{ confirmEachRound: true }`; select 값 `"confirm"`; `roundsChoiceValue(untilConsensus, rounds, confirmEachRound?)`; 라벨 `"라운드마다 확인"`
  - `api.ts`: `nextRound(id: string): Promise<void>`
  - `SessionView.confirmEachRound?: true`, `segment.confirmEachRound?: true`, `SessionView.paused?: { round: number }`
  - `ViewMessage.round`에 `"pause"` (text `"waiting"` | `"continued"`, ordinal = 라운드)
  - `DirectiveForm` props에 `onContinue?: () => Promise<void>; onConclude?: () => Promise<void>` (view.paused일 때 버튼)

- [ ] **Step 1: 실패 테스트**
  - sessionView: `"round_pause: paused·구분선(waiting), round_resume: paused 해제·구분선 continued"`; `"rounds_end·turn_start·session_end·retry_start도 paused 해제"`; `"session_start·followup_start의 confirmEachRound 반영"`
  - roundsSelect: `parseRoundsChoice("confirm")` → `{ confirmEachRound: true }`, `roundsChoiceValue(false, 50, true)` → `"confirm"`, `roundsChoiceLabel("confirm")`
  - render: `"멈춤 중 DirectiveForm에 '계속'·'결론 내기' 버튼, 아니면 없음"` (renderToStaticMarkup)
- [ ] **Step 2:** `npx vitest run test/web` → FAIL
- [ ] **Step 3:** 구현
  - RoundsSelect 옵션 "라운드마다 확인" + 안내 `⚠ 라운드가 끝날 때마다 멈춥니다. 멈춘 동안 다른 세션은 시작할 수 없습니다.`
  - StatusBar: confirm이면 `R3 · 라운드마다 확인`, paused면 `R3 · 확인 대기`; 진행 막대는 무제한과 같이(상한 숨김)
  - ChatLog: pause 구분선 `⏸ R3 끝 · 확인 대기` / `▶ R3 뒤 계속`
  - DirectiveForm: paused면 "계속" = 입력에 글이 있으면 지시 먼저 보내고(`onSubmit`) 성공 시 `onContinue`; "결론 내기" = `onConclude`. 실패 문구는 기존 오류 줄.
  - App: `onContinue={() => nextRound(selected)}`, `onConclude={() => concludeSession(selected)}`, 후속 질문 기본값에 segment의 confirmEachRound
- [ ] **Step 4:** PASS + `npm run typecheck`
- [ ] **Step 5:** 화면 확인: `COMM_FAKE=1 PORT=4399`로 "라운드마다 확인" 세션 → 멈춤 상태 스크린샷(데스크톱 1280, 모바일 500) → `/next-round` 후 R2 진행 확인
- [ ] **Step 6:** 커밋 `[feat] 라운드마다 확인 화면`

### Task 5: 기록·최종 검증

**Files:** Modify `CHANGELOG.md`, `CLAUDE.md` (Gotchas)

- [ ] **Step 1:** CLAUDE.md Gotchas 한 줄: 라운드마다 확인 = `confirmEachRound` + rounds 50(무제한과 구분은 `untilConsensus` 여부); 멈춤은 실행을 살려 둔 await라 멈춘 동안 실행 자리 점유; 멈춤 판정은 마지막 `round_pause` 뒤 해제 이벤트 유무; 매니저 메서드 이름 `continue`는 후속 질문.
- [ ] **Step 2:** CHANGELOG `## 2026-12-22` `### 기능 추가` 항목 + 관련 커밋
- [ ] **Step 3:** `npm run typecheck && npm test` → 전부 통과
- [ ] **Step 4:** 커밋 `[docs] 라운드마다 확인 변경 기록·주의점`
