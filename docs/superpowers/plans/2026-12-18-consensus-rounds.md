# 합의할 때까지 라운드 + 지금 결론 내기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 새 세션·후속 질문에 "합의할 때까지(최대 10)" 모드와, 진행 중 "지금 결론 내기" 버튼을 추가한다.

**Architecture:** 합의 모드에선 각 발언 마지막 줄 `[합의: 예|아니오 - 쟁점]`을 파싱해 `turn_end.agreement`로 싣고, 한 라운드 전원 "예"면 결론으로 간다. 결론 요청은 SessionManager가 run 플래그를 세우고 runSession이 턴 사이에 확인한다. 라운드 종료 사유는 `rounds_end` 이벤트로 기록·표시한다.

**Tech Stack:** TypeScript, Fastify, React 19, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-18-consensus-rounds-design.md`

## Global Constraints

- 합의 모드 상한 `MAX_CONSENSUS_ROUNDS = 10`. 숫자 모드 1~5 그대로.
- 합의 판정을 위한 추가 CLI 호출 금지.
- `untilConsensus` 없는 기존 이벤트/메타는 숫자 모드로 읽힌다(마이그레이션 없음).
- `turn_end.text`는 원문 그대로 저장한다. 표시 줄 제거는 UI에서만.
- 새 종료 경로를 만들지 않는다: 결론 요청도 기존 summary → `session_end` 흐름을 탄다(CLAUDE.md Gotcha: 종료는 `store.finish` 경유).
- AI 출력은 `SafeMarkdown`으로만 렌더링.

## Review Focus

1. AI가 표시 줄을 굵게(`**[합의: 예]**`)·백틱·뒤 공백과 함께 쓰거나, 표시 뒤에 한 줄을 더 쓴 경우 → 마지막 비어있지 않은 줄 기준, 장식 허용. 본문 중간의 `[합의: 예]`는 무시. (Task 1 테스트)
2. 한 라운드 도중(일부만 "예") 다음 라운드에서 이전 "예"를 다시 셈하지 않음 → 라운드마다 새로 판정. (Task 2 테스트)
3. 결론 요청이 결론 정리 중·세션 종료 후에 들어옴 → 무시(409), 예외 없음. 결론 요청 후 중지 → stopped. (Task 2·3 테스트)
4. 후속 질문에 합의 모드 → 상한은 구간 기준 10, 라운드 번호는 세션 전체 기준 유지. (Task 2 테스트)
5. 구버전 세션(필드 없음) 재생·후속 질문이 그대로 동작. (Task 4 테스트)

---

### Task 1: 합의 표시 파싱 + 프롬프트

**Files:**
- Create: `server/orchestrator/consensus.ts`
- Modify: `server/types.ts`, `server/orchestrator/prompts.ts`
- Test: `test/orchestrator/consensus.test.ts`, `test/orchestrator/prompts.test.ts`

**Interfaces:**
- Produces:
  - `export const MAX_CONSENSUS_ROUNDS = 10`
  - `export type Agreement = { agreed: boolean; issue?: string }` (types.ts)
  - `export function parseAgreement(text: string): Agreement | undefined` — 표시 없으면 undefined
  - `export function stripAgreement(text: string): string` — 표시 줄(마지막 비어있지 않은 줄이 표시일 때만) 제거 후 trimEnd
  - `buildTurnPrompt`/`buildFallbackPrompt` args에 `untilConsensus?: boolean` 추가 (totalRounds는 상한 값)

- [ ] **Step 1: 실패 테스트 작성** (`consensus.test.ts`)
  - `parseAgreement("본문\n\n[합의: 예]")` → `{ agreed: true }`
  - `parseAgreement("본문\n[합의: 아니오 - 비용 추정 근거]")` → `{ agreed: false, issue: "비용 추정 근거" }`
  - `**[합의: 예]**`, `` `[합의: 예]` ``, `[합의:예]  ` 모두 `{ agreed: true }`
  - 표시가 마지막 비어있지 않은 줄이 아니면 undefined: `"[합의: 예]\n이후 문장"`
  - 표시 없음 → undefined
  - `stripAgreement("본문\n\n[합의: 예]\n")` → `"본문"`, 표시 없는 텍스트는 그대로
- [ ] **Step 2: 실패 확인** — `npx vitest run test/orchestrator/consensus.test.ts` → FAIL (모듈 없음)
- [ ] **Step 3: 구현** — 마지막 비어있지 않은 줄에서 `*`·`` ` ``·공백 장식을 벗긴 뒤 `/^\[합의:\s*(예|아니오)\s*(?:[-–—:]\s*(.+?))?\s*\]$/`.
- [ ] **Step 4: 프롬프트 테스트 추가** (`prompts.test.ts`)
  - `untilConsensus: true, round: 2, totalRounds: 10` → 헤더 `[라운드 2 · 합의할 때까지 (최대 10)]`, 지시에 `[합의: 예]`와 `[합의: 아니오 - ` 문구 포함, `CONVERGE_MARKER` 미포함
  - `round: 10, totalRounds: 10, untilConsensus: true` → `CONVERGE_MARKER` 포함
  - role `critic` + untilConsensus → "결론을 바꿀 정도가 아니면" 문구 포함; `proposer`엔 미포함
  - untilConsensus 없음 → 기존 출력과 동일(기존 테스트 유지)
  - `buildFallbackPrompt`도 같은 헤더·지시
- [ ] **Step 5: 구현** — 합의 지시 문구(고정):
  - 공통: `"발언 맨 마지막 줄에 지금 결론을 내도 될 만큼 합의됐으면 [합의: 예], 아니면 [합의: 아니오 - 남은 핵심 쟁점 한 줄]을 써라."`
  - critic 추가: `"반론자라도 남은 쟁점이 결론을 바꿀 정도가 아니면 [합의: 예]로 답해라."`
  - 상한 라운드에서만 기존 `CONVERGE_MARKER` 마지막 지시 추가.
- [ ] **Step 6: 통과 확인** — `npx vitest run test/orchestrator` → PASS
- [ ] **Step 7: 커밋** — `[feat] 합의 표시 파싱과 합의 모드 프롬프트 추가`

### Task 2: runSession 합의 모드·결론 요청

**Files:**
- Modify: `server/types.ts`, `server/orchestrator/runSession.ts`
- Test: `test/orchestrator/runSession.test.ts`

**Interfaces:**
- Consumes: Task 1 전부
- Produces:
  - `SessionEvent` 추가/변경:
    - `session_start`·`followup_start`에 `untilConsensus?: true`
    - `turn_end`에 `agreement?: Agreement`
    - `{ type: "rounds_end"; reason: "consensus" | "max" | "user"; round: number }` (숫자 모드 정상 종료는 emit 안 함)
  - `RunSessionOptions`에 `untilConsensus?: boolean`, `shouldConclude?: () => boolean`. untilConsensus면 runSession이 `rounds`를 무시하고 `MAX_CONSENSUS_ROUNDS` 사용.

- [ ] **Step 1: 실패 테스트 작성**
  - 합의 모드, A·B 모두 R2에 `[합의: 예]` → 턴 4개, `rounds_end{reason:"consensus", round:2}`, 이어서 summary_start, done
  - R1에 A만 예, R2에 B만 예 → 합의 아님(라운드별 판정), R3 진행
  - 끝까지 아니오 → 턴 20개(2슬롯×10), `rounds_end{reason:"max", round:10}`
  - 표시 없는 발언 → `turn_end.agreement` 없음, 합의로 세지 않음
  - 숫자 모드에선 `[합의: 예]` 발언이어도 agreement 미부착, `rounds_end` 없음
  - `shouldConclude`가 A의 R1 turn_end 뒤 true → B 턴 없이 `rounds_end{reason:"user", round:1}` → summary → done (숫자 모드·합의 모드 각각)
  - `shouldConclude`가 summary_start 이후 true가 돼도 영향 없음
  - 후속(resume, startRound 4) 합의 모드: 첫 턴 round 4, 상한은 구간 10 → 최대 round 13; `followup_start.untilConsensus === true`, `followup_start.rounds === 10`
- [ ] **Step 2: 실패 확인** — `npx vitest run test/orchestrator/runSession.test.ts` → FAIL
- [ ] **Step 3: 구현** — 라운드 루프에서 슬롯별 턴 후 `shouldConclude?.()` 확인(턴 시작 전 위치도 포함해 "현재 발언은 끝까지"), 라운드 끝에 `agreements.length === participants.length && all agreed`면 consensus. emit하는 `rounds`는 합의 모드에서 상한값.
- [ ] **Step 4: 통과 확인** — `npx vitest run test/orchestrator` → PASS
- [ ] **Step 5: 커밋** — `[feat] runSession 합의 모드와 결론 요청 처리`

### Task 3: SessionManager·HTTP

**Files:**
- Modify: `server/types.ts`(CreateSessionInput·FollowupInput·SessionMeta에 `untilConsensus?: boolean`), `server/sessionManager.ts`, `server/http.ts`, `web/api.ts`
- Test: `test/server/sessionManager.test.ts`, `test/server/http.test.ts`

**Interfaces:**
- Produces:
  - `SessionManager.conclude(id: string): boolean` — 실행 중인 그 세션이면 플래그 세우고 true, 아니면 false
  - `POST /api/sessions/:id/conclude` → `{ ok: true }` | 409 `{ error: "결론을 낼 수 있는 진행 중 세션이 아닙니다" }`
  - 요청 본문: `untilConsensus: true`면 `rounds` 검증 생략(서버가 10으로 저장), 아니면 기존 1~5 검증. `untilConsensus`가 boolean 아닌 값이면 400.
  - `web/api.ts`: `concludeSession(id: string): Promise<void>`

- [ ] **Step 1: 실패 테스트 작성**
  - http: `{untilConsensus:true}`(rounds 없음) 생성 → 200, meta `rounds: 10, untilConsensus: true`; `{untilConsensus:"yes"}` → 400; 후속도 동일
  - http: conclude 진행 중 → 200, 없는/끝난 세션 → 409
  - manager: FakeAgent 느린 턴 중 `conclude` → 남은 턴 없이 done, 기록에 `rounds_end{reason:"user"}`; summary 중 conclude → 결과 정상
  - manager: 새 run 시작 시 플래그는 false(이전 run 플래그가 새지 않음)
- [ ] **Step 2: 실패 확인** — `npx vitest run test/server` → FAIL
- [ ] **Step 3: 구현** — `Running`에 `concludeRequested: boolean`(occupy에서 false), launch에서 `shouldConclude: () => run.concludeRequested` 전달, start/continue가 `untilConsensus` 전달·meta 저장.
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npx vitest run test/server` → PASS
- [ ] **Step 5: 커밋** — `[feat] 합의 모드 입력과 결론 요청 API 추가`

### Task 4: 화면 상태·데모

**Files:**
- Modify: `web/sessionView.ts`, `server/agents/demo.ts`
- Test: `test/web/sessionView.test.ts`, `test/agents/demo.test.ts`

**Interfaces:**
- Produces (SessionView):
  - `untilConsensus: boolean` (session_start에서, 후속은 `segment.untilConsensus`)
  - 메시지에 `agreement?: Agreement` (turn_end에서)
  - `rounds_end` → 메시지 목록에 `{ slotId: "", round: "rounds_end", text: <reason>, done: true }` 구분 항목
- [ ] **Step 1: 실패 테스트 작성**
  - session_start(untilConsensus) → `view.untilConsensus === true`; 필드 없는 구버전 이벤트 → false
  - turn_end(agreement) → 해당 메시지 agreement 보존
  - rounds_end(consensus) → 구분 항목 추가, 이후 summary_start 정상
  - 데모: 합의 모드 프롬프트(턴 프롬프트에 `[합의:` 포함)면 2번째 발언부터 `[합의: 예]`로 끝남, 첫 발언은 `[합의: 아니오 - 데모 쟁점]`; 숫자 모드 프롬프트엔 표시 없음
- [ ] **Step 2: 실패 확인** — `npx vitest run test/web test/agents/demo.test.ts` → FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS
- [ ] **Step 5: 커밋** — `[feat] 화면 상태와 데모에 합의 모드 반영`

### Task 5: UI

**Files:**
- Modify: `web/components/NewSessionForm.tsx`, `web/components/FollowupForm.tsx`, `web/components/StatusBar.tsx`, `web/components/ChatLog.tsx`, `web/App.tsx`, `web/styles.css`
- Test: `test/web/render.test.ts`

**Interfaces:**
- Consumes: Task 3 `concludeSession`, Task 4 SessionView 필드, Task 1 `stripAgreement`(web에서 server 모듈 import는 기존 패턴대로 상대경로)

- [ ] **Step 1: 실패 테스트 작성** (render 테스트 기존 방식)
  - 라운드 선택: `<select>` 옵션 1~5 + `합의할 때까지 (최대 10)`; 후자 선택 시 제출값 `{ untilConsensus: true }`(rounds 미포함). 후속 폼 동일.
  - agreement 있는 메시지: 본문에 `[합의:` 미표시, 배지 `🤝 합의` / `⚔ 쟁점: <issue>`
  - rounds_end 구분선 문구: consensus `🤝 합의 도달 — 결론 정리`, max `⏱ 최대 라운드 도달 — 결론 정리`, user `⏩ 사용자 요청 — 결론 정리`
  - StatusBar: 합의 모드면 `R2 / 최대 10`; running이고 마지막 메시지가 summary가 아니면 `지금 결론 내기` 버튼, 누르면 `결론 요청됨`으로 비활성
- [ ] **Step 2: 실패 확인** — `npx vitest run test/web/render.test.ts` → FAIL
- [ ] **Step 3: 구현** — 숫자 입력을 select로 교체. 결론 요청 상태는 StatusBar 로컬 state(세션 바뀌면 key로 리셋).
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` → 전부 PASS
- [ ] **Step 5: 헤드리스 Edge 확인** — `COMM_FAKE=1 PORT=4399`로 띄우고 합의 모드 세션 생성 → 끝난 뒤 `--dump-dom`으로 배지·구분선 존재 확인, `--screenshot` 1장(scratchpad에 저장, 커밋 안 함)
- [ ] **Step 6: 커밋** — `[feat] 합의 모드 선택·결론 요청 버튼·합의 배지 UI`

### Task 6: 기록

**Files:** `CHANGELOG.md`(2026-12-18 섹션), `CLAUDE.md`(Gotcha: 합의 표시는 마지막 비어있지 않은 줄만, turn_end.text는 원문 저장·UI에서 제거)

- [ ] **Step 1:** CHANGELOG 기능 추가 항목 + 관련 커밋 목록 작성
- [ ] **Step 2:** `npm run typecheck && npm test` → PASS
- [ ] **Step 3: 커밋** — `[docs] 합의 모드 CHANGELOG·Gotcha 반영`
