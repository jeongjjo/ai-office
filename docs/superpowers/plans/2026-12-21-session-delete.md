# 세션 삭제·보관 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 사이드바에서 세션을 보관(숨김)·꺼내기·완전 삭제한다.

**Architecture:** 보관은 `SessionMeta.archived`를 `updateMeta`로 저장한다. 삭제는 SessionManager가 진행 중 여부를 확인하고 `deleting` 표시를 건 뒤 작업 폴더 → 로컬 LLM 대화 기록 → `store.remove`(결론 → JSON) 순서로 지운다. 화면은 전체 목록을 받아 `archived`로 거른다.

**Tech Stack:** TypeScript, Fastify, React 19, vitest

**Spec:** `docs/superpowers/specs/2026-12-21-session-delete-design.md`

## Global Constraints

- SessionStore 캐시는 디스크 작업이 성공한 뒤에만 바꾼다.
- id는 `SAFE_ID`(`/^[A-Za-z0-9_-]+$/`)로 검사하고 `meta.id === id`를 확인한다(`load`가 이미 함).
- 진행 중(준비 중 포함)·삭제 중 세션의 보관·삭제는 409, 없으면 404.
- `~/.claude`·`~/.codex`는 건드리지 않는다. 지우는 범위는 `sessionsDir/<id>.json`, `sessionsDir/<id>.result.md`, `workspaceRoot/<id>/`, `threadsDir/<resumeId>.json`(openai-compat 슬롯만).
- 데모 모드는 `storagePaths(ROOT, FAKE)`의 경로만 쓴다.
- `server/http.ts` `onRequest` Host·Origin 검사는 바꾸지 않는다.
- 검증: `npm run typecheck && npm test`, 헤드리스 Edge 렌더링.

## Review Focus

1. 대소문자만 다른 id(`ABC` vs `abc`)로 DELETE → 404, 파일 그대로 (Task 1, 3).
2. 경로 탈출 id(`..%2Fx`, `a.b`)로 DELETE·PATCH → 404, 아무것도 안 지움 (Task 1, 3).
3. 결론 파일 삭제가 실패(쓰기 금지 폴더) → reject, JSON·캐시·목록 그대로, 권한 복구 후 재삭제 성공 (Task 1).
4. 후속 질문 준비 중(`continue`가 자리 점유)인 세션 DELETE → 409 (Task 2).
5. openai-compat resumeId가 `../x` 같은 이상한 값 → 건너뜀, 다른 파일 안 지움 (Task 2).

---

### Task 1: SessionStore 보관·삭제

**Files:**
- Modify: `server/types.ts` (`SessionMeta`에 `archived?: true`)
- Modify: `server/store/sessionStore.ts`
- Test: `test/store/sessionStore.test.ts`

**Interfaces:**
- Produces: `SessionStore.setArchived(id: string, archived: boolean): Promise<SessionMeta>` (없으면 throw `세션 없음`), `SessionStore.remove(id: string): Promise<boolean>` (없음·잘못된 id → false)

- [ ] **Step 1: 실패하는 테스트**
  - `setArchived: true면 archived 저장(재로드해도 유지), false면 키 제거` — 새 `SessionStore(dir)`로 다시 읽어 `meta.archived === true` / `"archived" in meta === false`.
  - `setArchived: 디스크 저장 실패면 캐시 그대로` — `chmodSync(dir, 0o500)` 후 reject, `get().meta.archived` undefined.
  - `remove: json·result.md 삭제, 캐시 제거, list에서 빠짐, get null` — finish로 result.md 만든 뒤.
  - `remove: 없는 id·잘못된 id(../x)·대소문자 다른 id(A vs a)는 false, 파일 그대로`.
  - `remove: 디렉터리 쓰기 금지면 reject, json 그대로·get 성공, 권한 복구 후 재시도 true`.
- [ ] **Step 2:** `npx vitest run test/store/sessionStore.test.ts` → 새 테스트 FAIL
- [ ] **Step 3: 구현** — `setArchived`는 `updateMeta`(`archived ? {...m, archived: true} : 키 제거`) 후 `rec.meta` 반환. `remove`는 `load` → null이면 false. `enqueue` 안에서 `rm(result.md, {force})` → `rm(json)`(ENOENT 무시) → 성공 후 `cache`·`seqs` 삭제. `queues.delete(id)`는 enqueue 결과 이후에.
- [ ] **Step 4:** 같은 명령 → PASS
- [ ] **Step 5:** 커밋 `[feat] 세션 저장소: 보관 표시·삭제`

### Task 2: SessionManager 보관·삭제·삭제 중 가드

**Files:**
- Modify: `server/agents/openaiCompat.ts` (`THREAD_ID` export)
- Modify: `server/sessionManager.ts`, `server/main.ts`(threadsDir 전달)
- Modify: `test/server/helpers.ts` (`makeManager`가 `threadsDir: join(root, "threads")`도 넘기고 반환)
- Test: `test/server/sessionManager.test.ts`

**Interfaces:**
- Consumes: Task 1 `setArchived`, `remove`
- Produces: `SessionManager.archive(id: string, archived: boolean): Promise<SessionMeta>`, `SessionManager.delete(id: string): Promise<void>`; 둘 다 `BusyError`(진행·준비·삭제 중, 디스크 status running) / `NotFoundError`. deps에 `threadsDir?: string`.

- [ ] **Step 1: 실패하는 테스트**
  - `delete: 끝난 세션의 workspace/<id>, sessions json·result.md 삭제, 다른 세션 폴더는 그대로`.
  - `delete: openai-compat 슬롯 resumeId의 threads 파일만 삭제, claude 슬롯 resumeId 이름의 파일·'../x' resumeId는 건드리지 않음` — store에 meta를 직접 만들고 `setResumeId`로 넣는다. 레지스트리 configs에 openai-compat 에이전트 하나 추가(`makeRegistry` + `registry.add`).
  - `delete·archive: 진행 중(GateAgent) 세션 → BusyError, 파일 그대로`.
  - `delete: continue 준비 중(자리 점유 직후) → BusyError` — `continue` 호출을 await하지 않고 바로 delete.
  - `delete 진행 중엔 continue·retry → BusyError, subscribe → null` — store.remove를 지연시키는 방식(`vi.spyOn(store, "remove")`로 게이트).
  - `없는 id → NotFoundError`.
- [ ] **Step 2:** `npx vitest run test/server/sessionManager.test.ts` → FAIL
- [ ] **Step 3: 구현** — `private deleting = new Set<string>()`. 공통 가드 `assertIdle(id)`(동기): `running?.id === id || deleting.has(id)` → Busy. `delete`: 가드 → `deleting.add` → try { `store.get`(null → NotFound), `meta.status === "running"` → Busy, `rm(join(workspaceRoot,id),{recursive,force})`, openai-compat 슬롯(`agents.configs()`에서 adapter 확인) resumeId 중 `THREAD_ID` 통과분 `rm(threadsDir/<rid>.json,{force})`, `store.remove` } finally `deleting.delete`. `continue`·`retry` 첫 검사에 `deleting.has(id)` → Busy, `subscribe` 시작에 `deleting.has(id)` → null.
- [ ] **Step 4:** 같은 명령 → PASS
- [ ] **Step 5:** 커밋 `[feat] 세션 매니저: 보관·삭제와 삭제 중 가드`

### Task 3: HTTP API + 웹 클라이언트 함수

**Files:**
- Modify: `server/http.ts`, `web/api.ts`
- Test: `test/server/http.test.ts`

**Interfaces:**
- Consumes: Task 2 `archive`, `delete`
- Produces: `PATCH /api/sessions/:id` body `{archived: boolean}` → `SessionMeta`; `DELETE /api/sessions/:id` → `{ok: true}`. 웹: `archiveSession(id: string, archived: boolean): Promise<SessionMeta>`, `deleteSession(id: string): Promise<void>`.

- [ ] **Step 1: 실패하는 테스트**
  - `PATCH archived true → 200, GET /api/sessions 항목에 archived: true`; `false → 키 없음`.
  - `PATCH 본문 오류({archived:"y"}, {}) → 400`.
  - `DELETE → 200, 이후 GET /api/sessions/:id 404, /events 404`.
  - `진행 중 세션 PATCH·DELETE → 409`, `없는 id·대소문자 다른 id·%2E%2E%2Fx → 404`.
  - `DELETE에 외부 Origin → 403` (onRequest 유지 확인).
- [ ] **Step 2:** `npx vitest run test/server/http.test.ts` → FAIL
- [ ] **Step 3: 구현** — 기존 라우트처럼 `BusyError→409`, `NotFoundError→404`. `api.ts`는 `postJson(..., "PATCH")`, DELETE는 `fetch(url, {method:"DELETE"})`(본문 없음, content-type 없음 — Fastify가 빈 JSON 본문을 400으로 거절).
- [ ] **Step 4:** 같은 명령 → PASS
- [ ] **Step 5:** 커밋 `[feat] 세션 보관·삭제 API`

### Task 4: 사이드바 UI

**Files:**
- Modify: `web/components/SessionList.tsx`, `web/App.tsx`, `web/styles.css`
- Create: `web/components/DeleteConfirm.tsx`
- Test: `test/web/render.test.ts`

**Interfaces:**
- Consumes: Task 3 `archiveSession`, `deleteSession`
- Produces: `SessionList` props `{ sessions; selected; onSelect; showArchived: boolean; onToggleArchived(): void; onArchive(id, archived: boolean): void; onDelete(s: SessionMeta): void }`. `DeleteConfirm` props `{ dialogRef; target: SessionMeta | null; onConfirm(): Promise<void> }`.

- [ ] **Step 1: 실패하는 테스트** (`renderToStaticMarkup`)
  - `기본: 보관 안 된 세션만, '보관함 보기 (1)' 토글, 항목에 보관·삭제 버튼`.
  - `showArchived: 보관 세션만, 꺼내기·삭제 버튼`.
  - `running 세션은 보관·삭제 버튼 disabled`.
  - `DeleteConfirm: 주제와 '되돌릴 수 없음' 문구`.
- [ ] **Step 2:** `npx vitest run test/web/render.test.ts` → FAIL
- [ ] **Step 3: 구현** — 항목 구조: `<li><button 선택/><span className="session-actions"><button>보관</button><button>삭제</button></span></li>`(버튼 중첩 금지). 액션은 `:hover`·`:focus-within`에서 보이고 `@media (max-width: 760px)`엔 항상. 확인 창은 `dialog.delete-confirm`(전역 dialog 덮기: `margin:auto; height:fit-content; width:min(92vw,380px)`), 확인 버튼 autofocus·실패 시 창 안에 오류 표시. App: 삭제 성공 시 보고 있던 세션이면 `setSelected(null)`, `setShowForm(true)`, `history.replaceState(null,"","/")`; 이후 `refresh()`. 보관·꺼내기 후 `refresh()`. 실패는 `alert(error.message)`.
- [ ] **Step 4:** 같은 명령 → PASS, `npm run typecheck`
- [ ] **Step 5:** 커밋 `[feat] 사이드바 세션 보관·삭제 UI`

### Task 5: 화면 확인·문서·마무리

- [ ] `npm run typecheck && npm test` 전체 PASS
- [ ] 데모 서버(`COMM_FAKE=1 PORT=<빈 포트>`, 빌드 후)에서 세션 2개 생성 → API로 하나 보관 → 헤드리스 Edge `--screenshot`으로 목록·보관함·확인 창 렌더링 확인(scratchpad에 저장, 필요하면 확인용 쿼리 없이 DOM으로)
- [ ] `CHANGELOG.md` 2026-12-21 섹션에 기능 추가 기록, `CLAUDE.md` Gotchas에 "llm-threads 파일명은 세션 id가 아니라 resumeId" + "삭제 중 가드(deleting)" 추가
- [ ] 커밋 `[docs] 세션 삭제·보관 기록`
