# 진행 중 지시 추가 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 진행 중 세션에 사용자 지시를 보내면 각 참가자가 자기 다음 턴에 한 번 받고, 결론에도 반영되게 한다.

**Architecture:** 서버 대기열(`Running.directives`) → `runSession`이 순차 턴 시작 직전·결론 시작 직전에 꺼내 `directive` 이벤트로 저장하고 `Directive{text, round, position}` 목록에 쌓는다. position = 그 시점 transcript 길이(앞선 `turn_end` 수). 참가자는 `position >= lastSpokeAt`인 지시를 발언 사이 구분선으로 받는다. transcript(`Said[]`) 타입은 바꾸지 않는다.

**Tech Stack:** TypeScript, Fastify, React, Vitest

**Spec:** `docs/superpowers/specs/2026-12-22-live-directive-design.md`

## Global Constraints

- 지시 1건 상한 `MAX_DIRECTIVE_LENGTH = 2000`자, 앞뒤 공백 제거 후 빈 문자열 거부.
- 지시는 턴 프롬프트(stdin)로만 넘긴다. 시스템 프롬프트(argv)에 넣지 않는다.
- 구분선 문구: 프롬프트 `📣 사용자 지시: <text>`, 화면 `📣 지시`.
- `planRetry` 재개 위치는 `turn_end`만으로 계산(지시는 무시).
- 결론 정리 시작(`summary_start`) 뒤 지시는 409.
- 검증: `npm run typecheck && npm test`.

## Review Focus

1. 마지막 라운드 마지막 턴 진행 중에 보낸 지시 → 결론 시작 직전에 `directive` 이벤트로 남고 결론 프롬프트에 들어간다(유실 없음). → Task 3 테스트
2. 지시 후 "지금 결론 내기" → 남은 턴 없이 결론, 지시는 결론 프롬프트에. → Task 3 테스트
3. 턴 사이에 지시 2건 → 다음 턴에 순서대로 둘 다, 그다음 턴엔 다시 안 감. → Task 3 테스트
4. 지시 이벤트 뒤 실패 → 재시도에서 아직 못 받은 참가자의 첫 턴에 전달. → Task 3 테스트
5. 공백만 있는 지시·2000자 초과 → 400, 결론 정리 중 → 409. → Task 4 테스트

---

### Task 1: 이벤트 타입·기록 복원

**Files:**
- Modify: `server/types.ts` (SessionEvent 유니온)
- Modify: `server/orchestrator/history.ts`
- Test: `test/orchestrator/history.test.ts`, `test/orchestrator/retry.test.ts`

**Interfaces:**
- Produces:
  - `SessionEvent` 에 `{ type: "directive"; text: string; round: number }`
  - `history.ts`: `export interface Directive { text: string; round: number; position: number }`
  - `History.directives: Directive[]` (항상 존재, 없으면 `[]`)
  - `history.ts`: `export type Entry = Said | { directive: string; round: number }` 와 `export function interleave(transcript: Said[], directives: Directive[], from = 0): Entry[]` — `transcript.slice(from)`에 `position >= from`인 지시를 `transcript[position]` 앞(끝이면 맨 뒤)에 끼운다. 같은 position은 입력 순서 유지.

- [ ] **Step 1: 실패 테스트 작성**

`history.test.ts`:
```ts
it("directive: 앞선 turn_end 수를 position으로 복원", () => {
  const h = restoreHistory([start, te("a", 1), { type: "directive", text: "X", round: 1 }, te("b", 1), { type: "directive", text: "Y", round: 2 }], ps);
  expect(h.directives).toEqual([{ text: "X", round: 1, position: 1 }, { text: "Y", round: 2, position: 2 }]);
});
it("interleave: from 이후 발언 사이에 지시, from 이전 지시는 제외", () => {
  // t = [a1, b1, a2], d = [{X,pos 1}, {Y,pos 3}, {Z,pos 0}]
  expect(interleave(t, d, 1)).toEqual([{ directive: "X", round: 1 }, t[1], t[2], { directive: "Y", round: 2 }]);
});
```
`retry.test.ts`: 지시 이벤트가 섞여도 `planRetry` 결과가 지시 없는 같은 이벤트와 같다.

- [ ] **Step 2:** `npx vitest run test/orchestrator/history.test.ts test/orchestrator/retry.test.ts` → FAIL(`directives` undefined)
- [ ] **Step 3:** 타입 추가, `restoreHistory`에서 `directive` 이벤트를 `position = transcript.length`로 수집, `interleave` 구현
- [ ] **Step 4:** 같은 명령 → PASS, `npm run typecheck` 통과(History 리터럴 쓰는 테스트에 `directives: []` 보충)
- [ ] **Step 5:** 커밋 `[feat] 진행 중 지시 이벤트·기록 복원`

### Task 2: 프롬프트에 지시 반영

**Files:**
- Modify: `server/orchestrator/prompts.ts`
- Test: `test/orchestrator/prompts.test.ts`

**Interfaces:**
- Consumes: `Entry`, `Directive` (Task 1)
- Produces:
  - `export const DIRECTIVE_PREFIX = "📣 사용자 지시:"`
  - `buildTurnPrompt` 의 `newMessages: (Msg & { round?: number } | { directive: string; round: number })[]`
  - `buildFallbackPrompt`·`buildSummaryPrompt` 에 `directives?: Directive[]` 인자

- [ ] **Step 1: 실패 테스트 작성**
```ts
it("턴 프롬프트: 지시는 발언 사이 구분선, 지시 줄에 우선 반영 문구", () => {
  const p = buildTurnPrompt({ ..., newMessages: [{ directive: "비용은 빼", round: 2 }, bMsg] });
  expect(p).toMatch(/📣 사용자 지시: 비용은 빼[\s\S]*### B/);
  expect(p).toContain("사용자 지시를 우선 반영해");
});
it("지시가 없으면 우선 반영 문구도 없다", ...);
it("폴백·결론: 전체 기록의 위치대로 구분선, 결론엔 지시 목록 섹션", () => {
  const s = buildSummaryPrompt({ topic, transcript: [a1, b1], directives: [{ text: "X", round: 1, position: 1 }] });
  expect(s).toMatch(/### R1 · A[\s\S]*📣 사용자 지시: X[\s\S]*### R1 · B/);
  expect(s).toContain("사용자 지시 (순서대로):\n1. X");
});
```
- [ ] **Step 2:** `npx vitest run test/orchestrator/prompts.test.ts` → FAIL
- [ ] **Step 3:** `formatMessages`·`formatTranscript`가 지시 항목을 `---\n📣 사용자 지시: <text>`로 출력(후속 질문 구분선 끼우기와 공존). 폴백·결론은 `interleave(transcript, directives)`로 합친다. 턴 프롬프트에 지시 항목이 있으면 `지시:` 줄 앞에 "사용자 지시를 우선 반영해. 지시와 네 역할이 충돌하면 지시를 따르되 이유를 밝혀." 추가. 결론 프롬프트는 지시가 있을 때만 `사용자 지시 (순서대로):` 목록 섹션.
- [ ] **Step 4:** PASS + `npm run typecheck`
- [ ] **Step 5:** 커밋 `[feat] 프롬프트에 사용자 지시 반영`

### Task 3: runSession 지시 꺼내기·전달

**Files:**
- Modify: `server/orchestrator/runSession.ts`
- Test: `test/orchestrator/runSession.test.ts` (새 `describe("runSession 진행 중 지시")`), `test/orchestrator/independentRound.test.ts`

**Interfaces:**
- Consumes: Task 1·2
- Produces: `RunSessionOptions.takeDirectives?: () => string[]` (호출마다 대기열을 비우고 돌려준다)

- [ ] **Step 1: 실패 테스트 작성** (테스트용 대기열: `const q: string[] = []; takeDirectives: () => q.splice(0)`, FakeAgent 프롬프트 기록으로 확인)
  - `"A R1 끝난 뒤 넣은 지시: B R1·A R2 프롬프트에 한 번씩, B R2엔 없음, directive 이벤트 round 1"`
  - `"턴 사이 지시 2건은 순서대로 둘 다 전달"`
  - `"마지막 턴 진행 중 넣은 지시: summary_start 직전 directive 이벤트, 결론 프롬프트에 포함"`
  - `"지시 후 결론 요청: rounds_end user → directive → summary_start 순서, 결론 프롬프트에 지시"`
  - `"재시도: 기록에 지시가 있고 B가 아직 못 받았으면 B 재시도 첫 턴에 전달"` (history.directives에 position 넣어 전달)
  - `"resume 폴백 프롬프트에 지시 구분선"`
  - independentRound: `"독립 1라운드 중 넣은 지시는 2라운드 첫 턴에 전달, 1라운드 프롬프트엔 없음"`
- [ ] **Step 2:** `npx vitest run test/orchestrator` → 새 테스트 FAIL
- [ ] **Step 3:** 구현
  - `const directives: Directive[] = [...(prior?.directives ?? [])]`
  - `flushDirectives(round)`: `takeDirectives?.()` 각각 `emit({type:"directive", text, round})` + `directives.push({text, round, position: transcript.length})`
  - 순차 루프: `shouldConclude` 확인 **뒤**, `turn_start` emit **앞**에서 `flushDirectives(round)`. 독립 라운드에선 부르지 않는다.
  - 결론: `summary_start` emit 직전 `flushDirectives(transcript.at(-1)?.round ?? startRound)` (await 없이 이어서 emit — 사이에 지시가 끼어들 틈이 없어야 Task 4의 409 판정이 맞다).
  - 턴 프롬프트 `newMessages`: `interleave(transcript, directives, since).filter((e) => !("slotId" in e) || e.slotId !== p.slotId)`
  - 폴백·결론 프롬프트에 `directives` 전달.
- [ ] **Step 4:** `npx vitest run test/orchestrator` → PASS
- [ ] **Step 5:** 커밋 `[feat] 토론 진행 중 지시를 다음 턴에 전달`

### Task 4: SessionManager·HTTP

**Files:**
- Modify: `server/sessionManager.ts`, `server/http.ts`
- Test: `test/server/sessionManager.test.ts`, `test/server/http.test.ts`

**Interfaces:**
- Consumes: `takeDirectives` (Task 3)
- Produces:
  - `export const MAX_DIRECTIVE_LENGTH = 2000` (`server/http.ts`, `MAX_TOPIC_LENGTH` 옆)
  - `SessionManager.addDirective(id: string, text: string): number | null` — 대기 건수, 진행 중 아님·결론 정리 중이면 `null`
  - `POST /api/sessions/:id/directive` body `{ text: string }` → 200 `{ pending: number }` / 400 / 409

- [ ] **Step 1: 실패 테스트 작성**
  - sessionManager: `"addDirective: 진행 중이면 대기 건수, 다음 턴 뒤 directive 이벤트 저장"` (GateAgent로 첫 턴 붙잡고 추가 → release), `"summary_start 이후 null"`, `"다른 id·끝난 세션 null"`, `"이전 run 대기 지시가 다음 run으로 새지 않는다"`
  - http: `"directive: 빈 문자열·공백만·2001자 400, 없는 세션 409, 진행 중 200 {pending:1}"`
- [ ] **Step 2:** `npx vitest run test/server/sessionManager.test.ts test/server/http.test.ts` → FAIL
- [ ] **Step 3:** `Running`에 `directives: string[]`, `summarizing: boolean`(occupy에서 초기화). `launch`의 `emit`에서 `summary_start`면 **동기로** `run.summarizing = true`(pipe 대기 전). `takeDirectives: () => run.directives.splice(0)`. HTTP는 `conclude` 라우트 옆, 검증 후 `trim()`한 값 전달.
- [ ] **Step 4:** PASS
- [ ] **Step 5:** 커밋 `[feat] 진행 중 지시 API`

### Task 5: 화면

**Files:**
- Create: `web/components/DirectiveForm.tsx`
- Modify: `web/api.ts`, `web/sessionView.ts`, `web/components/ChatLog.tsx`, `web/App.tsx`, `web/styles.css`
- Test: `test/web/sessionView.test.ts`

**Interfaces:**
- Consumes: HTTP (Task 4), `directive` 이벤트 (Task 1)
- Produces:
  - `api.ts`: `sendDirective(id: string, text: string): Promise<{ pending: number }>`
  - `ViewMessage.round` 에 `"directive"` 추가 (`slotId: ""`, `text` = 지시, `done: true`)
  - `DirectiveForm(props: { view: SessionView; onSubmit: (text: string) => Promise<{ pending: number }> })`

- [ ] **Step 1: 실패 테스트** `sessionView.test.ts`: `"directive: 구분선 메시지 추가, 진행 중 발언·슬롯 상태는 그대로"`
- [ ] **Step 2:** `npx vitest run test/web/sessionView.test.ts` → FAIL
- [ ] **Step 3:** 구현
  - reducer `case "directive"` → 메시지 추가
  - ChatLog: `followup-divider` 패턴으로 `directive-divider` (`📣 지시` + 본문 pre-wrap)
  - DirectiveForm: 한 줄 input(`maxLength` 2000) + "보내기", Enter 제출, 오류 문구 표시. "대기 N건" = 보낸 건수 − (마운트 이후 늘어난 directive 메시지 수), 0이면 숨김. 표시 조건: `view.status === "running"` 이고 마지막 메시지가 summary가 아님(StatusBar의 `summarizing`과 같은 판정).
  - App: StatusBar 바로 아래, `key={\`directive-${selected}\`}`
- [ ] **Step 4:** PASS + `npm run typecheck`
- [ ] **Step 5:** 화면 확인 — `COMM_FAKE=1 PORT=4399` 서버로 3라운드 세션 시작 → 지시 보내기 → 헤드리스 Edge `--screenshot`으로 입력칸·대기 표시·구분선 확인 (CLAUDE.md UI 확인 규칙)
- [ ] **Step 6:** 커밋 `[feat] 진행 중 지시 입력칸·구분선`

### Task 6: 기록·최종 검증

**Files:**
- Modify: `CHANGELOG.md`, `CLAUDE.md` (Gotchas)

- [ ] **Step 1:** CLAUDE.md Gotchas에 한 줄: 지시 위치는 저장하지 않고 앞선 `turn_end` 수로 복원; 꺼내는 곳은 순차 턴 직전·결론 직전 두 곳뿐이고 결론 쪽은 `summary_start`와 await 없이 붙어 있어야 409 판정과 경쟁이 없다; 새 턴 경로를 만들면 `flushDirectives`도.
- [ ] **Step 2:** CHANGELOG `## 2026-12-22` / `### 기능 추가` 항목
- [ ] **Step 3:** `npm run typecheck && npm test` → 전부 통과
- [ ] **Step 4:** 커밋 `[docs] 진행 중 지시 변경 기록·주의점`
