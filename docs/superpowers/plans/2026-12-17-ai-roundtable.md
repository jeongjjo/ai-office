# AI 회의실 (comm) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 주제를 넣으면 Claude Code·Codex CLI 참가자들이 N라운드 토론 후 결론 글을 내고, 그 과정을 웹 UI(하이브리드: 상태바 + 채팅 로그)에서 실시간으로 보는 로컬 도구.

**Architecture:** 단일 Fastify 프로세스가 오케스트레이터를 돌린다. 각 참가 슬롯은 `AgentAdapter`(CLI child process → JSONL 파싱 → `AgentEvent` 정규화)를 통해 발언하고, 오케스트레이터는 `SessionEvent`를 SessionManager로 흘린다. SessionManager는 JSON 파일에 저장하고 SSE로 브라우저(Vite+React)에 push한다.

**Tech Stack:** Node 24, TypeScript (ESM), Fastify 5, Vitest, tsx, Vite + React 18, react-markdown, concurrently.

**Spec:** `docs/superpowers/specs/2026-12-17-ai-roundtable-design.md`

## Global Constraints

- 로컬 단일 프로세스. Docker/MSA/k8s 없음. 인증은 각 CLI 구독 로그인 사용, API 키 없음.
- 대상 CLI: Claude Code 2.1.351, codex-cli 0.169.0. CLI 실행은 `child_process.spawn`(shell: false) — 프롬프트는 argv/stdin으로 전달, 셸 문자열 조립 금지.
- 토론 모드: 쓰기/Bash 도구 차단, 웹 검색은 모든 참가자 허용, 파일 읽기는 `workspaces/<sessionId>/` 안으로 제한.
- 참가 슬롯 2~4개, 같은 agentId 중복 허용. 모든 상태(resumeId, 상태바, 발언)는 `slotId` 기준.
- 라운드 기본 3, 허용 1~5. 동시 실행 세션 1개(초과 시 409). 턴 타임아웃 기본 300000ms.
- 역할: `proposer`(제안자) / `critic`(비판자) / `free`(자유 토론자). 조합 제한 없음. 결론 작성자 = 첫 proposer 슬롯, 없으면 첫 슬롯.
- 저장: `data/sessions/<id>.json`, `data/sessions/<id>.result.md`. 텍스트 델타는 저장하지 않고 턴 단위 `turn_end.text`로 저장.
- 자동 테스트는 실제 CLI 호출 금지(fixture/FakeAgent만).
- 커밋 메시지: `[구분] 한국어 요약` (`[feat]`/`[fix]`/`[chore]`/`[docs]`/`[refactor]`). AI 관련 트레일러(Co-Authored-By 등) 금지.
- 완료 검증: `npm run typecheck && npm test` 통과.
- 서버 포트 4317, Vite dev 5173(`/api` → 4317 프록시).

## Review Focus

1. **청크 경계에서 잘린 JSONL 줄 / JSON 아닌 줄(경고·배너)**: 줄 버퍼링으로 이어붙이고 파싱 실패 줄은 무시(로그만). → Task 2 테스트.
2. **진행 중 새로고침/재접속**: 저장 이벤트 리플레이 + 진행 중 턴의 누적 텍스트가 중복 없이 한 번만 복원. → Task 8 테스트.
3. **따옴표·개행·5,000자 이상 주제**: 셸 해석 없이 그대로 CLI에 전달되고 깨지지 않음. → Task 3·4 args 테스트.
4. **에이전트가 빈 응답(final.text 공백)으로 끝남**: 해당 턴 오류 → 세션 failed, 기록 보존. → Task 6 테스트.
5. **결론 정리 중 중지 / 서버 재시작 시 running 세션**: stopped / interrupted로 정리되고 이후 새 세션 시작 가능. → Task 6·7·8 테스트.

---

## File Structure

```
package.json, tsconfig.json, vite.config.ts, vitest.config.ts, .gitignore, agents.json, README.md, CHANGELOG.md
server/
  types.ts                  공용 타입 (AgentEvent, AgentAdapter, Participant, SessionEvent …)
  agents/jsonl.ts           spawnJsonl: 프로세스 실행 + JSONL 줄 스트림 + stderr 수집 + abort
  agents/claudeCli.ts       buildClaudeArgs, mapClaudeLine, ClaudeCliAgent
  agents/codexCli.ts        buildCodexArgs, mapCodexLine, CodexCliAgent
  agents/fake.ts            FakeAgent (테스트용 스크립트 재생)
  agents/registry.ts        loadAgentConfigs, createAdapter, checkAvailability
  orchestrator/participants.ts  assignSlots, pickSummarizer
  orchestrator/prompts.ts   buildSystemPrompt, buildTurnPrompt, buildSummaryPrompt, buildFallbackPrompt
  orchestrator/runSession.ts    runSession (라운드 루프)
  store/sessionStore.ts     SessionStore (파일 저장)
  sessionManager.ts         SessionManager (실행 1개 제한, 구독/리플레이, 중지)
  http.ts                   buildApp (Fastify 라우트 + SSE + 정적 파일)
  main.ts                   부팅
scripts/capture-fixtures.ts 실제 CLI 출력 캡처 (수동 실행)
scripts/smoke.ts            실제 CLI로 1라운드 세션 (수동 실행)
test/fixtures/*.jsonl       캡처된 CLI 출력
test/**/*.test.ts
web/
  index.html, main.tsx, App.tsx, api.ts, styles.css
  sessionView.ts            SSE 이벤트 → 화면 상태 reducer (순수 함수)
  useSessionStream.ts       EventSource 훅
  components/NewSessionForm.tsx, StatusBar.tsx, ChatLog.tsx, ResultCard.tsx, SessionList.tsx
```

---

### Task 1: 프로젝트 골격 + 공용 타입

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `server/types.ts`, `test/types.test.ts`

**Interfaces:**
- Produces (`server/types.ts`, 이후 모든 태스크가 사용):

```ts
export type Role = "proposer" | "critic" | "free";
export type Mode = "discuss" | "execute";

export interface AgentConfig {
  id: string; displayName: string;
  adapter: "claude-cli" | "codex-cli";
  color: string; avatar: string; model?: string;
}

export type AgentEvent =
  | { type: "status"; state: "thinking" | "tool"; detail?: string }
  | { type: "text_delta"; text: string }
  | { type: "final"; text: string; resumeId?: string }
  | { type: "error"; message: string };

export interface AgentRunInput {
  prompt: string; systemPrompt: string; cwd: string;
  resumeId?: string; mode: Mode; signal: AbortSignal;
}
export interface AgentAdapter { id: string; run(input: AgentRunInput): AsyncIterable<AgentEvent>; }

export interface Participant { slotId: string; agentId: string; role: Role; label: string; }

export type SessionStatus = "running" | "done" | "failed" | "stopped" | "interrupted";

export type SessionEvent =
  | { type: "session_start"; topic: string; participants: Participant[]; rounds: number }
  | { type: "turn_start"; slotId: string; agentId: string; round: number; role: Role }
  | { type: "status"; slotId: string; state: "thinking" | "tool"; detail?: string }
  | { type: "text_delta"; slotId: string; text: string }
  | { type: "turn_end"; slotId: string; round: number; text: string }
  | { type: "summary_start"; slotId: string }
  | { type: "session_end"; status: SessionStatus; result?: string }
  | { type: "error"; slotId?: string; message: string };

export type StoredEvent = SessionEvent & { seq: number; ts: string };

export interface SessionMeta {
  id: string; topic: string; participants: Participant[]; rounds: number;
  status: SessionStatus; createdAt: string; endedAt?: string;
}
export interface SessionRecord { meta: SessionMeta; events: StoredEvent[]; }

export interface CreateSessionInput {
  topic: string; participants: { agentId: string; role: Role }[]; rounds: number;
}
```

- [ ] **Step 1: `git init`, `.gitignore`** — `node_modules/ dist/ data/ workspaces/ .superpowers/` 포함.
- [ ] **Step 2: `package.json`** — `"type": "module"`, scripts: `dev`(concurrently `tsx watch server/main.ts` + `vite`), `build`(`vite build`), `start`(`tsx server/main.ts`), `test`(`vitest run`), `typecheck`(`tsc --noEmit`). deps: fastify, @fastify/static, react, react-dom, react-markdown, nanoid. devDeps: typescript, tsx, vitest, vite, @vitejs/plugin-react, @types/react, @types/react-dom, @types/node, concurrently. `npm install`.
- [ ] **Step 3: `tsconfig.json`** — `strict`, `"module": "ESNext"`, `"moduleResolution": "Bundler"`, `"jsx": "react-jsx"`, `allowImportingTsExtensions` + `noEmit`(실행은 tsx/vite), `include: ["server","web","test","scripts"]`. import 경로는 `.ts`/`.tsx` 확장자 명시.
- [ ] **Step 4: `server/types.ts`** 위 내용 그대로 작성.
- [ ] **Step 5: 스모크 테스트** `test/types.test.ts` — `const e: SessionEvent = { type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }; expect(e.type).toBe("turn_start")`.
- [ ] **Step 6: 검증** — `npm run typecheck && npm test` → 둘 다 통과.
- [ ] **Step 7: Commit** — `git add -A && git commit -m "[chore] 프로젝트 골격 및 공용 타입 추가"`

---

### Task 2: JSONL 프로세스 러너 + CLI 실측/fixture 캡처

**Files:**
- Create: `server/agents/jsonl.ts`, `scripts/capture-fixtures.ts`, `test/fixtures/` (캡처 결과), `test/agents/jsonl.test.ts`, `test/helpers/echo-jsonl.mjs`

**Interfaces:**
- Produces:

```ts
export interface JsonlRunResult { exitCode: number | null; stderr: string; aborted: boolean; }
export function spawnJsonl(
  cmd: string, args: string[],
  opts: { cwd: string; signal: AbortSignal; stdin?: string },
): { lines: AsyncIterable<unknown>; done: Promise<JsonlRunResult> };
```

- [ ] **Step 1: 실패 테스트** `test/agents/jsonl.test.ts` — `test/helpers/echo-jsonl.mjs`(인자로 받은 문자열을 청크 경계가 줄 중간에 걸리도록 쪼개 stdout에 쓰고, 중간에 `not json` 줄을 섞는 노드 스크립트)를 `process.execPath`로 실행:
  - `it("청크 경계에서 잘린 줄을 이어붙이고 JSON 아닌 줄은 건너뛴다")` → lines 수집 결과 `toEqual([{a:1},{b:"x\ny"}])`.
  - `it("abort 시 프로세스를 종료하고 aborted=true")` → 무한 출력 스크립트 실행 후 `controller.abort()`; `(await done).aborted === true`.
  - `it("stderr를 수집한다")` → `done.stderr`에 스크립트가 쓴 문자열 포함.
  - `it("stdin 옵션을 전달한다")`.
- [ ] **Step 2: 실행해서 실패 확인** — `npx vitest run test/agents/jsonl.test.ts` → FAIL (모듈 없음).
- [ ] **Step 3: 구현** — `spawn(cmd, args, { cwd, shell: false, signal 미사용 })`; abort 시 `SIGTERM` → 3초 후 `SIGKILL`. stdout을 utf8로 받아 `\n` 기준 버퍼링, `JSON.parse` 실패 줄은 무시. stderr는 최대 8KB까지 보관.
- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS.
- [ ] **Step 5: 실측 스크립트** `scripts/capture-fixtures.ts` — 임시 빈 디렉터리에서 아래를 실행해 각 출력을 `test/fixtures/<name>.jsonl`로 저장(주제: "점심 메뉴 정하는 가장 공정한 방법은? 한 문단으로."):
  - `claude-first`: `claude -p <prompt> --output-format stream-json --verbose --include-partial-messages --append-system-prompt <sys> --allowedTools WebSearch WebFetch Read Glob Grep --disallowedTools Bash Edit Write NotebookEdit`
  - `claude-resume`: 위 결과의 session_id로 `--resume <id>` 추가해 후속 질문
  - `claude-websearch`: 웹 검색을 유도하는 프롬프트(“오늘 서울 날씨를 검색해서 한 줄로”)
  - `codex-first`: `codex exec --json -s read-only -C <dir> --skip-git-repo-check <prompt>` (+ 웹 검색 활성화 방식 확인: `codex --search exec …`, `-c tools.web_search=true` 등 중 실제로 web_search 이벤트가 나오는 쪽)
  - `codex-resume`: `codex exec resume <thread_id> --json …`
  - `codex-websearch`
- [ ] **Step 6: 수동 실행** — `npx tsx scripts/capture-fixtures.ts` (구독 사용량 소모, 수동 1회). fixture 6개 생성 확인.
- [ ] **Step 7: 실측 결과 기록** — 확정된 플래그 조합, resume 방법, Codex 웹 검색 지정법, 외부 경로 읽기 차단 가능 여부(각 CLI에 `cat ~/.zshrc` 상당의 읽기를 요청해 결과 확인)를 `docs/superpowers/specs/…-design.md` §5.2 아래 "실측 결과" 블록으로 추가. 외부 읽기를 플래그로 못 막으면 Task 5의 시스템 프롬프트 금지 문구 + README 한계 명시로 대응.
- [ ] **Step 8: Commit** — `[feat] JSONL 프로세스 러너 및 CLI 출력 fixture 추가`

---

### Task 3: Claude 어댑터

**Files:**
- Create: `server/agents/claudeCli.ts`, `test/agents/claudeCli.test.ts`

**Interfaces:**
- Consumes: `spawnJsonl` (Task 2), `AgentAdapter/AgentEvent/AgentRunInput` (Task 1)
- Produces:

```ts
export function buildClaudeArgs(input: Omit<AgentRunInput, "signal" | "cwd">, model?: string): string[];
export function mapClaudeLine(line: unknown): AgentEvent[];   // 상태 없는 1줄 → 0..n 이벤트
export class ClaudeCliAgent implements AgentAdapter { constructor(id: string, model?: string); }
```

- [ ] **Step 1: 실패 테스트**
  - `buildClaudeArgs`: prompt가 `'따옴표" 와\n개행'+"가".repeat(5000)`일 때 args에 **그 문자열이 단일 원소로 그대로** 들어있음; `--output-format stream-json`, `--verbose`, `--append-system-prompt <sys>` 포함; `resumeId: "abc"`면 `["--resume","abc"]` 포함, 없으면 미포함; discuss 모드에서 `Bash`,`Edit`,`Write`가 disallowed 목록에 있음.
  - fixture 재생: `claude-first.jsonl`의 각 줄을 `mapClaudeLine`에 넣어 flat한 결과에 `text_delta`가 1개 이상, 마지막이 `final`이고 `final.text.trim().length > 0`, `final.resumeId`가 fixture init 줄의 `session_id`와 같음.
  - `claude-websearch.jsonl` 재생 시 `{type:"status", state:"tool"}` 이벤트가 있고 detail에 도구명이 들어감.
  - `result` 줄이 `is_error: true`면 `{type:"error"}`로 매핑.
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/claudeCli.test.ts` → FAIL.
- [ ] **Step 3: 구현** — 매핑은 Task 2에서 확정한 fixture 기준(예상: `stream_event`의 text delta → `text_delta`, assistant의 `tool_use` → `status:tool` + detail=도구명, 첫 이벤트 → `status:thinking`, `result` → `final`). `ClaudeCliAgent.run`은 `spawnJsonl("claude", args, …)` 후 매핑 이벤트를 yield, 프로세스가 `final` 없이 끝나면 `error`(stderr 앞 500자 포함) yield.
- [ ] **Step 4: 통과 확인** → PASS.
- [ ] **Step 5: Commit** — `[feat] Claude CLI 어댑터 추가`

---

### Task 4: Codex 어댑터

**Files:**
- Create: `server/agents/codexCli.ts`, `test/agents/codexCli.test.ts`

**Interfaces:**
- Produces:

```ts
export function buildCodexArgs(input: Omit<AgentRunInput, "signal">, model?: string): string[];
export function mapCodexLine(line: unknown): AgentEvent[];
export class CodexCliAgent implements AgentAdapter { constructor(id: string, model?: string); }
```

- Codex는 시스템 프롬프트 플래그가 없으므로 `systemPrompt + "\n\n---\n\n" + prompt`를 프롬프트로 전달(매 턴).

- [ ] **Step 1: 실패 테스트**
  - args: 긴/특수문자 프롬프트가 단일 원소로 보존(또는 stdin 전달로 확정했다면 stdin 내용과 일치); `--json`, `-s read-only`, `-C <cwd>`, `--skip-git-repo-check`, Task 2에서 확정한 웹 검색 옵션 포함; resumeId 있으면 `exec resume <id>` 형태.
  - `codex-first.jsonl` 재생 → 마지막 `final.text` 비어있지 않음, `final.resumeId` = fixture의 thread id.
  - `codex-websearch.jsonl` 재생 → `status:tool` + detail 포함.
  - 실패 이벤트(예: `turn.failed`/`error`) → `{type:"error"}`.
  - Codex가 델타를 주지 않으면 메시지 완료 아이템을 `text_delta` 1개로 내보낸 뒤 `final`.
- [ ] **Step 2: 실패 확인** → FAIL.
- [ ] **Step 3: 구현** — Task 3과 동일 패턴.
- [ ] **Step 4: 통과 확인** → PASS.
- [ ] **Step 5: Commit** — `[feat] Codex CLI 어댑터 추가`

---

### Task 5: 레지스트리 · 참가 슬롯 · 프롬프트 · FakeAgent

**Files:**
- Create: `agents.json`, `server/agents/registry.ts`, `server/agents/fake.ts`, `server/orchestrator/participants.ts`, `server/orchestrator/prompts.ts`, `test/orchestrator/participants.test.ts`, `test/orchestrator/prompts.test.ts`, `test/agents/registry.test.ts`

**Interfaces:**
- Produces:

```ts
// registry.ts
export function loadAgentConfigs(path: string): AgentConfig[];
export function createAdapter(cfg: AgentConfig): AgentAdapter;
export function checkAvailability(cfgs: AgentConfig[]): Promise<Record<string, boolean>>; // `<cmd> --version` 성공 여부
// participants.ts
export function assignSlots(input: CreateSessionInput["participants"], cfgs: AgentConfig[]): Participant[];
export function pickSummarizer(ps: Participant[]): Participant;
// prompts.ts
export function buildSystemPrompt(p: Participant, topic: string, allParticipants: Participant[]): string;
export function buildTurnPrompt(args: { participant: Participant; round: number; totalRounds: number;
  topic: string; newMessages: { label: string; role: Role; text: string }[] }): string;
export function buildSummaryPrompt(args: { topic: string; transcript: { label: string; role: Role; round: number; text: string }[] }): string;
export function buildFallbackPrompt(args: { participant: Participant; round: number; totalRounds: number;
  topic: string; transcript: { label: string; role: Role; round: number; text: string }[] }): string;
// fake.ts
export class FakeAgent implements AgentAdapter {
  constructor(id: string, script: (input: AgentRunInput, callIndex: number) => AgentEvent[] | "hang");
  calls: AgentRunInput[];
}
```

- `agents.json`: `[{id:"claude",displayName:"Claude",adapter:"claude-cli",color:"#d97757",avatar:"🧑‍💻"},{id:"codex",displayName:"Codex",adapter:"codex-cli",color:"#10a37f",avatar:"🧑‍🔧"}]`
- 프롬프트에 반드시 들어갈 내용(문구 튜닝은 자유):
  - system: 참가자 라벨·역할 설명(제안자/비판자/자유 토론자 정의는 스펙 §6), 다른 참가자 목록, "발언은 400단어 이내", "작업 폴더 밖 파일을 읽지 말 것", "파일을 수정하지 말 것".
  - turn: 라운드별 지시 — R1 / 중간 라운드 / 마지막 라운드(수렴: 합의점·남은 이견 명시). `totalRounds === 1`이면 R1이 곧 마지막이므로 R1 지시 + 수렴 지시를 함께.
  - summary: 출력 형식 `## 결론 요약` / `## 근거` / `## 남은 이견` / `## 다음 액션`.

- [ ] **Step 1: 실패 테스트**
  - `assignSlots([{claude,proposer},{claude,critic},{codex,free}])` → slotId 3개 모두 다름, label `["Claude #1","Claude #2","Codex"]`.
  - `assignSlots`가 참가자 1명 또는 5명, 미등록 agentId에 대해 throw.
  - `pickSummarizer`: `[critic(codex), proposer(claude)]` → claude 슬롯; `[critic, critic]` → 첫 슬롯.
  - `buildTurnPrompt`: round 3/3이면 수렴 지시 문구 포함, round 1/3이면 미포함; round 1/1이면 포함; newMessages의 label과 text가 모두 포함.
  - `buildSummaryPrompt`: 네 개 섹션 헤더 문자열 포함.
  - `buildSystemPrompt`: 역할별로 서로 다른 문자열, "400단어" 포함.
  - `loadAgentConfigs("agents.json")` → 2개, adapter 필드 검증 실패 시 throw.
- [ ] **Step 2: 실패 확인** → FAIL.
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인** — `npm test` → PASS.
- [ ] **Step 5: Commit** — `[feat] 에이전트 레지스트리, 참가 슬롯, 프롬프트 빌더 추가`

---

### Task 6: 오케스트레이터 (라운드 루프)

**Files:**
- Create: `server/orchestrator/runSession.ts`, `test/orchestrator/runSession.test.ts`

**Interfaces:**
- Consumes: Task 1 타입, Task 5 `pickSummarizer`/`build*Prompt`/`FakeAgent`
- Produces:

```ts
export interface RunSessionOptions {
  topic: string; participants: Participant[]; rounds: number;
  adapters: Record<string, AgentAdapter>;   // key = agentId
  workspaceDir: string; signal: AbortSignal;
  emit: (e: SessionEvent) => void;
  turnTimeoutMs?: number;                   // 기본 300000
}
export function runSession(opts: RunSessionOptions): Promise<{ status: SessionStatus; result?: string }>;
```

- 동작: `session_start` → 라운드 r=1..rounds, 슬롯 순서대로 `turn_start` → 어댑터 이벤트를 `status`/`text_delta`로 중계 → `final`이면 `turn_end{text}`. 슬롯별 `resumeId`를 기억해 다음 턴에 전달. `newMessages` = 그 슬롯의 직전 발언 이후 다른 슬롯들의 발언(첫 턴의 첫 슬롯은 빈 배열). 라운드 종료 후 `summary_start` → 결론 작성자 슬롯 실행(텍스트 델타는 `text_delta`로) → `session_end{status:"done", result}`.
- resume 폴백: resumeId를 넘긴 턴이 `error`로 끝나면 1회에 한해 resumeId 없이 `buildFallbackPrompt`(전체 기록)로 재시도.
- 턴 타임아웃 또는 `error`(폴백 후에도) 또는 `final.text.trim() === ""` → `error{slotId,message}` + `session_end{status:"failed"}`.
- `signal` abort → 실행 중 턴 중단, `session_end{status:"stopped"}`.

- [ ] **Step 1: 실패 테스트** (모두 FakeAgent 사용, `turnTimeoutMs: 50`)
  - `it("2슬롯×3라운드: turn_start 순서가 A,B,A,B,A,B 후 summary_start, session_end done")`.
  - `it("B의 R1 프롬프트에 A의 R1 발언이, A의 R2 프롬프트에 B의 R1 발언이 들어간다")` — `fake.calls[i].prompt` 검사.
  - `it("같은 agentId 두 슬롯은 resumeId를 각자 따로 이어간다")` — claude 슬롯 2개, Fake가 호출마다 `resumeId: "r"+callIndex` 반환 → 각 슬롯의 두 번째 호출 resumeId가 자기 첫 호출 값.
  - `it("resume 턴이 error면 resumeId 없이 전체 기록으로 1회 재시도")`.
  - `it("빈 final이면 failed + error 이벤트, 이전 turn_end는 유지")`.
  - `it("hang이면 타임아웃 후 failed")`.
  - `it("결론 정리 중 abort하면 stopped")`.
  - `it("결론 작성자는 첫 proposer 슬롯")` — `[critic, proposer]` 구성에서 summary_start.slotId가 두 번째 슬롯.
- [ ] **Step 2: 실패 확인** → FAIL.
- [ ] **Step 3: 구현** — 턴별 `AbortController`를 만들어 상위 signal과 타임아웃 모두 연결.
- [ ] **Step 4: 통과 확인** → PASS.
- [ ] **Step 5: Commit** — `[feat] 라운드 토론 오케스트레이터 추가`

---

### Task 7: 세션 저장소

**Files:**
- Create: `server/store/sessionStore.ts`, `test/store/sessionStore.test.ts`

**Interfaces:**
- Produces:

```ts
export class SessionStore {
  constructor(dataDir: string);                       // data/sessions
  create(meta: SessionMeta): Promise<void>;
  append(id: string, e: SessionEvent): Promise<StoredEvent>; // seq 증가, text_delta는 저장 안 하고 seq만 부여해 반환
  finish(id: string, status: SessionStatus, result?: string): Promise<void>; // meta 갱신 + result.md 작성
  get(id: string): Promise<SessionRecord | null>;
  list(): Promise<SessionMeta[]>;                     // createdAt 내림차순
  markInterrupted(): Promise<number>;                 // status running → interrupted, 개수 반환
}
```

- 쓰기는 임시 파일 후 rename(원자적). 세션별 쓰기 직렬화(프로미스 체인).

- [ ] **Step 1: 실패 테스트** (임시 디렉터리)
  - create → append(turn_end) ×2 + append(text_delta) → get: events 길이 2, seq 단조 증가.
  - finish("done","# 결론") → `<id>.result.md` 내용 일치, meta.status done, endedAt 존재.
  - list 정렬, 없는 id get → null.
  - running 세션 2개 + done 1개 → `markInterrupted()` = 2, 이후 status interrupted.
  - 동시에 append 20회 → 파일 손상 없이 20개(text_delta 제외) 저장.
- [ ] **Step 2~4: 실패 확인 → 구현 → 통과 확인.**
- [ ] **Step 5: Commit** — `[feat] 세션 파일 저장소 추가`

---

### Task 8: SessionManager + HTTP/SSE 서버

**Files:**
- Create: `server/sessionManager.ts`, `server/http.ts`, `server/main.ts`, `test/server/sessionManager.test.ts`, `test/server/http.test.ts`

**Interfaces:**
- Consumes: Task 5·6·7
- Produces:

```ts
// sessionManager.ts
export class SessionManager {
  constructor(deps: { store: SessionStore; adapters: Record<string, AgentAdapter>;
    agentConfigs: AgentConfig[]; workspaceRoot: string; turnTimeoutMs?: number });
  start(input: CreateSessionInput): Promise<{ id: string }>;   // 실행 중이면 BusyError
  stop(id: string): boolean;
  subscribe(id: string, onEvent: (e: StoredEvent) => void): Promise<() => void>; // 리플레이 후 라이브
  runningId(): string | null;
}
export class BusyError extends Error {}
// http.ts
export function buildApp(deps: { manager: SessionManager; store: SessionStore;
  agentConfigs: AgentConfig[]; availability: Record<string, boolean>; webDist?: string }): FastifyInstance;
```

- 라우트: `GET /api/agents`(configs + available), `POST /api/sessions`(검증: topic 1자 이상, rounds 1~5 정수, participants 2~4, 등록되고 available인 agentId → 실패 400 `{error}`; BusyError → 409), `GET /api/sessions`, `GET /api/sessions/:id`(없으면 404), `GET /api/sessions/:id/events`(SSE: `data: <StoredEvent JSON>\n\n`, 15초마다 `: ping`), `POST /api/sessions/:id/stop`. `webDist` 있으면 정적 서빙.
- subscribe 리플레이: 저장된 이벤트 → (진행 중 턴이 있으면) 현재 슬롯의 누적 텍스트를 `text_delta` 1개로 합성 → 이후 라이브 이벤트. 세션이 이미 끝났으면 리플레이 후 스트림 종료.
- `main.ts`: `loadAgentConfigs` → `checkAvailability` → `store.markInterrupted()` → `buildApp(...).listen({port:4317, host:"127.0.0.1"})`. 프로세스 종료 신호 시 실행 중 세션 stop.

- [ ] **Step 1: 실패 테스트** (FakeAgent 주입, `app.inject` 사용)
  - 세션 실행 중 두 번째 `POST /api/sessions` → 409.
  - rounds 0 / 6, participants 1개, 미등록 agentId, 빈 topic → 400.
  - 세션 중간(Fake가 첫 턴에서 델타 2개 후 대기)에 subscribe → 받은 이벤트에 앞선 저장 이벤트 + 합성 `text_delta` 1개(두 델타가 합쳐진 텍스트) 포함, 같은 텍스트 중복 없음.
  - 끝난 세션 subscribe → session_end까지 리플레이 후 종료 콜백.
  - stop 후 `runningId()` null, 새 세션 start 가능.
  - `GET /api/sessions/nope` → 404.
- [ ] **Step 2~4: 실패 확인 → 구현 → 통과 확인.**
- [ ] **Step 5: 수동 확인** — `npm start` 후 `curl -s localhost:4317/api/agents` → 두 에이전트 `available: true`.
- [ ] **Step 6: Commit** — `[feat] 세션 매니저 및 HTTP/SSE API 추가`

---

### Task 9: 웹 화면 상태 reducer + 스트림 훅

**Files:**
- Create: `vite.config.ts`, `web/index.html`, `web/main.tsx`, `web/api.ts`, `web/sessionView.ts`, `web/useSessionStream.ts`, `test/web/sessionView.test.ts`

**Interfaces:**
- Produces:

```ts
// sessionView.ts
export type SlotState = "idle" | "thinking" | "tool" | "writing" | "error";
export interface ViewMessage { slotId: string; round: number | "summary"; text: string; done: boolean; }
export interface SessionView {
  participants: Participant[]; rounds: number; currentRound: number;
  slotStates: Record<string, { state: SlotState; detail?: string }>;
  messages: ViewMessage[]; status: SessionStatus | "idle"; result?: string; error?: string;
  lastSeq: number;
}
export const initialView: SessionView;
export function reduceView(v: SessionView, e: StoredEvent): SessionView;
// useSessionStream.ts
export function useSessionStream(sessionId: string | null): SessionView;
// api.ts
export function fetchAgents(): Promise<(AgentConfig & { available: boolean })[]>;
export function createSession(input: CreateSessionInput): Promise<{ id: string }>;
export function listSessions(): Promise<SessionMeta[]>;
export function stopSession(id: string): Promise<void>;
```

- `vite.config.ts`: root `web`, react 플러그인, `server.proxy["/api"] = "http://127.0.0.1:4317"`, build outDir `../dist/web`.

- [ ] **Step 1: 실패 테스트** `reduceView`
  - turn_start → 해당 슬롯 `thinking`, 나머지 `idle`, currentRound 갱신, done=false 메시지 추가.
  - status tool + detail → `tool`/detail 반영; text_delta → `writing`, 메시지 텍스트 누적.
  - turn_end → 메시지 text를 turn_end.text로 교체, done=true, 슬롯 idle.
  - summary_start → round "summary" 메시지 추가.
  - session_end done → status/result 반영, 모든 슬롯 idle.
  - error{slotId} → 그 슬롯 `error`, view.error 설정.
  - `e.seq <= lastSeq`인 이벤트는 무시(재접속 중복 방지).
- [ ] **Step 2~4: 실패 확인 → 구현 → 통과 확인.** 훅은 EventSource로 `/api/sessions/:id/events` 구독, sessionId 바뀌면 `initialView`로 리셋 후 재구독.
- [ ] **Step 5: Commit** — `[feat] 웹 세션 상태 reducer 및 SSE 훅 추가`

---

### Task 10: 웹 UI 컴포넌트 (하이브리드 레이아웃)

**Files:**
- Create: `web/App.tsx`, `web/styles.css`, `web/components/NewSessionForm.tsx`, `StatusBar.tsx`, `ChatLog.tsx`, `ResultCard.tsx`, `SessionList.tsx`

**Interfaces:**
- Consumes: Task 9 전부.

레이아웃 (스펙 §7):

```
┌ 좌측 사이드바 ─────┐┌ 메인 ───────────────────────────────────────────┐
│ [+ 새 세션]        ││ StatusBar: 🧑‍💻 Claude #1 ● 작성 중 │ R2/3 ━━○── │ 🧑‍🔧 Codex ○ 대기 │ [중지] │
│ SessionList        ││ ChatLog: 라벨·역할·라운드 헤더 + 마크다운 본문(스트리밍)   │
│  (상태 배지)        ││ ResultCard: 결론 마크다운 [복사] [.md 다운로드]          │
└────────────────────┘└───────────────────────────────────────────────┘
```

- NewSessionForm: 주제 textarea, 슬롯 행(에이전트 select — unavailable은 disabled, 역할 select — 제안자/비판자/자유 토론자 + "구현자 (준비 중)"/"리뷰어 (준비 중)" disabled), 슬롯 추가(최대 4)/삭제(최소 2)/위·아래 이동, 라운드 수 1~5(기본 3). 기본값: Claude=제안자, Codex=비판자. 409/400 응답의 error를 폼 아래 표시.
- StatusBar: 슬롯 수만큼 아바타(agents.json의 avatar·color) 가로 배치, 상태 표시(대기/생각 중/🔎 detail/✍️ 작성 중/⚠ 오류), 진행 중 슬롯 강조·비활성 슬롯 반투명.
- ChatLog: 새 메시지 오면 하단 자동 스크롤(사용자가 위로 스크롤한 상태면 유지).
- ResultCard: status done일 때만. 다운로드 파일명 `<주제 앞 30자>.md`. failed/stopped/interrupted면 상태 배너.

- [ ] **Step 1: 구현.**
- [ ] **Step 2: 타입체크** — `npm run typecheck` → 통과.
- [ ] **Step 3: 수동 확인 (FakeAgent 데모 모드)** — `main.ts`에 `COMM_FAKE=1` 환경변수일 때 모든 어댑터를 지연 있는 FakeAgent로 대체하는 분기 추가. `COMM_FAKE=1 npm run dev` → 브라우저에서 세션 생성, 상태바 전환·스트리밍·결론 카드·새로고침 복원·중지 동작 확인.
- [ ] **Step 4: Commit** — `[feat] 하이브리드 레이아웃 웹 UI 추가`

---

### Task 11: 실제 CLI 스모크 · 문서 · CHANGELOG

**Files:**
- Create: `scripts/smoke.ts`, `README.md`, `CHANGELOG.md`

- [ ] **Step 1: `scripts/smoke.ts`** — 실제 어댑터로 `runSession`(Claude 제안자 + Codex 비판자, rounds 1)을 실행해 이벤트를 콘솔에 출력, 종료 status 출력.
- [ ] **Step 2: 실행** — `npx tsx scripts/smoke.ts` → 마지막 줄 `status: done`, 결론에 네 섹션 헤더 포함. 실패 시 원인을 어댑터 매핑/플래그에서 수정하고 fixture 재캡처.
- [ ] **Step 3: 실제 UI 확인** — `npm run dev` → 실제 CLI로 3라운드 세션 1회 완주.
- [ ] **Step 4: README** — 실행법(`npm install`, `npm run dev`, `COMM_FAKE=1`), 전제(두 CLI 로그인), 권한 정책과 Task 2에서 확인된 한계(외부 파일 읽기 차단 여부), 새 에이전트 추가 방법(어댑터 1개 + agents.json).
- [ ] **Step 5: CHANGELOG** — 전역 규칙 형식으로 `## 2026-12-17` / `### 기능 추가` / 항목 + `### 관련 커밋`.
- [ ] **Step 6: 최종 검증** — `npm run typecheck && npm test` → 통과.
- [ ] **Step 7: Commit** — `[docs] README 및 CHANGELOG 작성`
