# 발언별 도구 사용 기록 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 발언·결론 카드 아래에 AI가 읽은 파일·실행한 명령·웹 검색을 접는 목록으로 실시간 표시한다.

**Architecture:** 어댑터가 `tool_start`/`tool_end`/`tool_notice` AgentEvent를 내고, `runSession`이 slotId를 붙여 저장·전파한다. Claude는 stream-json `assistant`/`user` 메시지에서, Codex는 웹 검색은 `exec --json`, 명령은 rollout 기록 파일 1초 폴링 추적기에서 뽑는다. 화면은 리듀서가 열린 메시지에 붙이고 `ToolList`가 `<details>`로 그린다.

**Tech Stack:** TypeScript, Node fs, React, vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-tool-activity-design.md`

## Global Constraints

- `target` 최대 500자(`TOOL_TARGET_MAX = 500`), 넘으면 잘라 끝에 `…`.
- 폴링 간격 1000ms(`ROLLOUT_POLL_MS`), 파일 못 찾음 한도 30000ms(`ROLLOUT_FIND_TIMEOUT_MS`).
- notice 문구: `"Codex 실행 기록을 읽지 못해 명령 목록이 빠졌을 수 있음"`.
- 도구 기록 실패로 턴을 실패시키지 않는다. 명령·경로는 텍스트 노드로만 렌더링(SafeMarkdown 금지).
- 검증: `npm run typecheck && npm test`.

## Review Focus

- resume 턴에서 이전 턴 rollout 기록이 이번 발언에 섞임 → 시작 오프셋 = 실행 전 파일 크기 (Task 3 테스트).
- 폴링 시점에 줄이 반만 써진 상태 → 다음 폴링에서 이어 붙여 파싱 (Task 3 테스트).
- 독립 라운드에서 두 슬롯이 동시에 도구 이벤트 → 각자 열린 메시지에만 붙음 (Task 1 테스트).
- 프로세스가 끝나기 직전 기록된 호출이 final 뒤로 밀림 → final 전에 마지막 읽기 (Task 4 테스트).
- 참고 폴더 `/ref`와 `/ref2` → `/ref2/a.ts`를 `a.ts`로 줄이지 않음 (Task 5 테스트).

---

### Task 1: 이벤트 타입·runSession 전달·리듀서

**Files:**
- Modify: `server/types.ts`, `server/orchestrator/runSession.ts:127`, `web/sessionView.ts`
- Test: `test/web/sessionView.test.ts`, `test/orchestrator/runSession.test.ts`

**Interfaces:**
- Produces (`server/types.ts`):
  - `export type ToolKind = "read" | "search" | "command" | "web" | "other"`
  - `export const TOOL_TARGET_MAX = 500`, `export function clipTarget(s: string): string`
  - AgentEvent += `{ type: "tool_start"; callId: string; kind: ToolKind; target: string }` | `{ type: "tool_end"; callId: string; ok: boolean; exitCode?: number }` | `{ type: "tool_notice"; message: string }`
  - SessionEvent += 같은 세 개 + `slotId: string`
- Produces (`web/sessionView.ts`): `export interface ViewTool { callId: string; kind: ToolKind; target: string; state: "running" | "ok" | "fail"; exitCode?: number }`, `ViewMessage.tools?: ViewTool[]`, `ViewMessage.notice?: string`

- [ ] **Step 1: 실패 테스트** — `sessionView.test.ts`:
  - `tool_start` → 해당 슬롯 열린 메시지 `tools = [{callId:"c1", kind:"read", target:"a.ts", state:"running"}]`
  - `tool_end{ok:false, exitCode:2}` → 같은 callId의 state `"fail"`, exitCode 2; `ok:true` → `"ok"`
  - 두 슬롯 동시 열림(독립 라운드): s2 tool_start가 s1 메시지에 안 붙음
  - 열린 메시지 없을 때 tool_start → messages 변화 없음(lastSeq만 증가)
  - `tool_notice` → `notice` 설정
  - `runSession.test.ts`: FakeAgent가 `tool_start`를 내면 emit 목록에 `{type:"tool_start", slotId, callId, kind, target}`가 있다
- [ ] **Step 2: 실행해 실패 확인** — `npx vitest run test/web/sessionView.test.ts test/orchestrator/runSession.test.ts`
- [ ] **Step 3: 구현** — 타입, `speak`의 runOnce 루프에 세 이벤트 전달(slotId 부착), 리듀서 3 case(`patchOpen` 사용). slotStates는 건드리지 않는다.
- [ ] **Step 4: 통과 확인** — 같은 명령 + `npm run typecheck`
- [ ] **Step 5: 커밋** `[feat] 도구 사용 이벤트 타입·전달·화면 상태`

### Task 2: Claude 매퍼

**Files:** Modify `server/agents/claudeCli.ts` · Test `test/agents/claudeCli.test.ts`

**Interfaces:**
- Produces: `export function createClaudeMapper(): (line: unknown) => AgentEvent[]` (중복 id 기억 상태 보유). `mapClaudeLine`은 기존 동작 유지(무상태 export 그대로 두되 `ClaudeCliAgent.run`은 `createClaudeMapper()` 사용). 
- 매핑: `Read`→read(`file_path`), `Grep`→search(`pattern` + (`path` ? ` in ${path}` : "")), `Glob`→search(`pattern` + 동일), `WebSearch`→web(`query`), `WebFetch`→web(`url`), `Bash`→command(`command`), 그 외→other(`name`), `ToolSearch` 숨김(tool_result도 무시).

- [ ] **Step 1: 실패 테스트**
  - `assistant` content `[{type:"tool_use", id:"t1", name:"Read", input:{file_path:"/r/a.ts"}}]` → `[{type:"tool_start", callId:"t1", kind:"read", target:"/r/a.ts"}]`
  - 같은 줄 두 번 → 두 번째는 `[]`
  - `user` content `[{type:"tool_result", tool_use_id:"t1", is_error:true}]` → `[{type:"tool_end", callId:"t1", ok:false}]`
  - fixture `claude-websearch` replay → tool_start web 2건(query "서울 날씨 2026년 12월 17일"…), ToolSearch 없음, tool_end 2건 ok
  - 기존 status/text_delta/final 기대값 그대로(기존 테스트 유지)
  - target 600자 → 길이 500
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/claudeCli.test.ts`
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인**
- [ ] **Step 5: 커밋** `[feat] Claude 도구 호출·결과를 도구 이벤트로`

### Task 3: Codex rollout 추적기

**Files:** Create `server/agents/codexRollout.ts` · Test `test/agents/codexRollout.test.ts`

**Interfaces:**
- `export function codexSessionsDir(env = process.env): string` — `$CODEX_HOME/sessions` 또는 `~/.codex/sessions`
- `export function findRollout(dir: string, threadId: string): string | undefined` — 재귀로 `-${threadId}.jsonl` 끝나는 파일
- `export function extractExecCommands(js: string): string[]` — code mode JS에서 명령 추출. 규칙: `cmd\s*:\s*(<문자열>)` 리터럴, 그리고 `for (const X of [<문자열들>])` 배열의 문자열 리터럴(`'`/`"`/`` ` `` 지원, 이스케이프 해제). 없으면 `[]`.
- `export function parseRolloutRecord(rec: unknown): AgentEvent[]` — `response_item.payload`:
  - `custom_tool_call` name `exec` → 명령마다 `tool_start{callId:`${call_id}#${i}`, kind:"command"}`; 추출 0개면 1건 target=JS 원문
  - `function_call` name `exec_command`|`shell`|`shell_command` → arguments JSON의 `cmd`|`command`(배열이면 공백 join) → command 1건 `callId=call_id#0`
  - `local_shell_call` → `action.command` → command
  - 그 외 `custom_tool_call`/`function_call` → other(name) `callId#0`
  - `custom_tool_call_output`/`function_call_output` → 출력 텍스트 속 `"exit_code":N`을 순서대로 모아 `tool_end{callId:`${call_id}#${i}`, ok: code===0, exitCode}`; 숫자가 없으면 `#0` 하나 `ok:true`. (start 수보다 end가 적으면 남은 건 리듀서에서 running 유지 — 추적기는 출력 시 start 개수를 기억해 남은 `#i`를 `ok:true`로 닫는다)
  - `web_search_call` 등 나머지 → `[]`
- `export class RolloutTail { constructor(opts: { dir: string; threadId?: string; startOffset: number; now?: () => number }); setThreadId(id: string): void; poll(): AgentEvent[]; failed: boolean }` — poll은 동기(readSync)로 오프셋 이후 완성된 줄만 파싱, 반 줄 보관. 파일을 못 찾은 채 30초 지나거나 읽기 오류면 `tool_notice` 1회 내고 `failed=true`(이후 poll은 `[]`). JSON 파싱 실패 줄은 건너뜀.
- `export function rolloutSize(dir: string, threadId: string): number` — 파일 없으면 0.

- [ ] **Step 1: 실패 테스트** (임시 폴더를 dir로)
  - `extractExecCommands("text(await tools.exec_command({cmd:'cat a.txt'}))")` → `["cat a.txt"]`
  - 실제 기록 모양 `for (const cmd of ['cat inside.txt','echo \"$X\"']) text(await tools.exec_command({cmd}))` → `["cat inside.txt", 'echo "$X"']`
  - output `{"exit_code":0}`, `{"exit_code":1}` 두 청크 → `#0` ok, `#1` fail exitCode 1
  - RolloutTail: 파일에 2줄 + 반 줄 → poll은 2줄분, 나머지 쓰고 poll → 그 줄
  - startOffset = 기존 크기 → 이전 기록 무시
  - threadId 나중에 setThreadId, 파일 늦게 생성 → 찾은 뒤 정상
  - now를 31초 진행, 파일 없음 → notice 1회, 다음 poll `[]`
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/codexRollout.test.ts`
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인**
- [ ] **Step 5: 커밋** `[feat] Codex 실행 기록 파일 추적기`

### Task 4: Codex 어댑터 연결

**Files:** Modify `server/agents/codexCli.ts` · Test `test/agents/codexCli.test.ts`

**Interfaces:**
- Consumes: Task 3 전부.
- `createCodexMapper`: `item.started` `web_search` → 기존 status + `tool_start{callId:item.id, kind:"web", target: query || "웹 검색"}`; `item.completed` web_search → `tool_end{ok:true}` (completed의 query가 있으면 무시, start 기준). `command_execution`은 도구 이벤트 없음(status만 유지).
- `export async function* withRollout(src: AsyncIterable<AgentEvent>, tail: RolloutTail, opts: { pollMs?: number; threadIdOf?: () => string | undefined }): AsyncIterable<AgentEvent>` — src 이벤트와 타이머 poll 결과를 한 큐로 합친다. 매 poll 전 `threadIdOf()`로 threadId 갱신. src에서 `final`이 오면 `poll()` 한 번 더 한 결과를 먼저 내고 final. `error`/종료 시 타이머 정리. 소비자가 중간에 멈춰도(return) 타이머 정리.
- `CodexMapper`에 `threadId(): string | undefined` 추가.
- `CodexCliAgent.run`: `startOffset = input.resumeId ? rolloutSize(dir, resumeId) : 0`(spawn 전), `withRollout(preferLastError(...), new RolloutTail({...}), { threadIdOf: map.threadId })`.

- [ ] **Step 1: 실패 테스트**
  - fixture `codex-websearch` replay → tool_start web 1건 + tool_end
  - withRollout: 가짜 src(`text_delta`, 지연 후 `final`)와 임시 rollout 파일 — final 직전에 기록 줄을 추가해도 결과에서 해당 tool_start가 final보다 앞에 있다
  - withRollout: pollMs 10, src 대기 중 파일에 줄 추가 → final 전에 tool_start가 나온다(실시간)
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/codexCli.test.ts`
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** + `npm run typecheck`
- [ ] **Step 5: 커밋** `[feat] Codex 어댑터에 실행 기록 추적 연결`

### Task 5: 화면 `ToolList`·데모

**Files:** Create `web/components/ToolList.tsx` · Modify `web/components/ChatLog.tsx`, `web/styles.css`, `server/agents/demo.ts` · Test `test/web/render.test.ts`

**Interfaces:**
- `export function toolSummary(tools: ViewTool[]): string` — `"도구 N건 · 파일 a · 명령 b · 웹 c"`, 0인 종류 생략, 파일 = read+search, other는 N에만 포함.
- `export function displayTarget(target: string, referenceDir?: string): string` — `path.relative` 대신 웹용 구현: `target === ref` → `"."`, `target.startsWith(ref.endsWith("/") ? ref : ref + "/")` → 나머지, 아니면 원문. (Grep의 `" in <path>"`는 원문 유지)
- `ToolList({ tools, notice, referenceDir })` — `<details className="tools"><summary>▸ 요약</summary><ul>…</ul>{notice && <p className="tool-notice">⚠ {notice}</p>}</details>`. 아이콘 📄 read, 🔍 search, ⌘ command, 🌐 web, • other. 상태 ⏳ running / ✓ ok / `✗ ${exitCode ?? ""}` fail.
- ChatLog: 발언·결론 `msg-body` 안 MarkdownCard 아래(`tools?.length || notice`일 때).
- demo: thinking 다음에 `tool_start` read `server/http.ts`, `tool_end ok`, `tool_start` command `rg "referencePin" server`, `tool_end ok exitCode 0`, web 하나.

- [ ] **Step 1: 실패 테스트** — render:
  - tools 3건 메시지 → html에 `도구 3건`, `<details`, `server/http.ts`
  - `<script>`가 든 target → 이스케이프되어 `&lt;script&gt;`
  - `displayTarget("/ref2/a.ts", "/ref")` → `"/ref2/a.ts"`, `displayTarget("/ref/a.ts", "/ref")` → `"a.ts"`
  - `toolSummary`: read1 search1 command1 web0 → `"도구 3건 · 파일 2 · 명령 1"`
  - notice만 있는 메시지 → `⚠` 문구 표시
- [ ] **Step 2: 실패 확인** — `npx vitest run test/web/render.test.ts`
- [ ] **Step 3: 구현** (CSS: 고정폭, `white-space: pre-wrap`, `word-break: break-all`, 작은 글씨)
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test`
- [ ] **Step 5: 화면 확인** — `COMM_FAKE=1 PORT=<빈 포트>` 서버 + vite, 데모 세션 생성 후 헤드리스 Edge `--screenshot`(details 펼친 상태는 `?` 없이 확인 어려우면 `--dump-dom`으로 목록 존재 확인)
- [ ] **Step 6: 커밋** `[feat] 발언 카드에 도구 사용 목록 표시`

### Task 6: 실 CLI 확인·기록

- [ ] **Step 1:** 참고 폴더 지정 토론을 실 CLI(claude·codex)로 1라운드 돌려 저장된 세션 JSON에 `tool_start`가 Claude·Codex 모두 있는지 확인(스모크 스크립트 또는 서버 API).
- [ ] **Step 2:** `CHANGELOG.md` 2026-12-22 기능 추가 항목, `CLAUDE.md` Gotchas(Codex 명령 출처는 rollout만·resume 시작 오프셋·final 전 마지막 poll).
- [ ] **Step 3: 커밋** `[docs] 도구 사용 기록 설계·계획·기록`
