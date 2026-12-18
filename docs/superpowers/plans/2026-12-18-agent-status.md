# 에이전트 상태 확인 · 웹 등록 · 로컬 LLM 어댑터 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 에이전트별 설치·로그인·연결 상태를 보여주고, 웹에서 CLI 모델 변형·로컬 LLM(OpenAI 호환)을 등록해 회의에 넣는다.

**Architecture:** 어댑터 계약에 `checkStatus()`를 넣고, 정적 배열(`agentConfigs`·`availability`·`adapters`) 대신 `AgentRegistry`(기본 `agents.json` + 사용자 `data/agents.json`)가 설정·어댑터·상태를 가진다. 로컬 LLM 어댑터는 대화 기록을 파일로 두고 그 키를 resumeId로 돌려줘 기존 resume 흐름을 그대로 탄다.

**Tech Stack:** TypeScript, Fastify 5, React 19, Vitest, Node `fetch`

**Spec:** `docs/superpowers/specs/2026-12-18-agent-status-design.md`

## Global Constraints

- 테스트는 실제 CLI·LLM을 호출하지 않는다. CLI 판정은 실행 함수 주입, HTTP는 `node:http` 가짜 서버.
- 검증 명령: `npm run typecheck && npm test`
- UI 문구 한국어. AI 출력은 계속 `SafeMarkdown`으로만 렌더링(변경 없음).
- 쓰기 규칙: 파일 저장(임시 파일 → `rename`) 성공 후에만 메모리 상태 변경.
- 상태 문구: ok "연결됨", missing "미설치", auth "로그인 필요", unreachable "연결 안 됨", no_model "모델 없음", error "오류".
- 로컬 LLM 기본 주소 `http://127.0.0.1:11434/v1`. 저장 파일: 실제 `data/agents.json`·`data/llm-threads/`, 데모 `data/demo-agents.json`·`data/demo-llm-threads/`.
- 커밋: `[feat] 한국어 요약` (AI 트레일러 없음).

## Review Focus

1. 로컬 LLM 서버가 턴 도중 연결을 끊음 → 멈추지 않고 `error` 이벤트로 턴 실패 (Task 2 테스트)
2. 주소를 `.../v1/`처럼 끝 슬래시 포함 입력 → 정규화되어 `//models` 요청이 생기지 않음 (Task 3 테스트)
3. `data/agents.json`을 손으로 고쳐 깨짐 → 서버 시작 시 파일 경로 포함 명확한 오류 (Task 3 테스트)
4. 창 포커스 자동 확인과 ↻ 클릭이 겹침 → CLI 확인은 한 번만 실행 (Task 3 테스트)
5. 서버 재시작 후 `data/llm-threads` 파일이 없는 세션에 후속 질문 → `error` 이벤트로 기존 폴백(전체 기록)이 동작 (Task 2 테스트)

---

### Task 1: 상태 계약과 CLI 상태 확인

**Files:**
- Modify: `server/types.ts`, `server/agents/claudeCli.ts`, `server/agents/codexCli.ts`, `server/agents/fake.ts`, `test/server/helpers.ts`(GateAgent)
- Create: `server/agents/status.ts`
- Test: `test/agents/status.test.ts`

**Interfaces:**
- Produces (`server/types.ts`):
  ```ts
  export type AdapterKind = "claude-cli" | "codex-cli" | "openai-compat";
  export type AgentStatus = { state: "ok" } | { state: "missing" | "auth" | "unreachable" | "no_model" | "error"; hint: string };
  export interface AgentCapabilities { readFiles: boolean }
  interface AgentBase { id: string; displayName: string; color: string; avatar: string; builtin?: boolean; hidden?: boolean }
  export type AgentConfig = AgentBase & ({ adapter: "claude-cli" | "codex-cli"; model?: string } | { adapter: "openai-compat"; baseUrl: string; model: string });
  export interface AgentAdapter { id: string; run(input: AgentRunInput): AsyncIterable<AgentEvent>; checkStatus(): Promise<AgentStatus> }
  ```
- Produces (`server/agents/status.ts`):
  ```ts
  export type ExecResult = { code: number | null; stdout: string; failure?: "spawn" | "timeout" };
  export type Exec = (cmd: string, args: string[], timeoutMs: number) => Promise<ExecResult>;
  export const execCommand: Exec;           // spawn, stdin 무시, 시간 초과 시 kill
  export const CHECK_TIMEOUT_MS = 10_000;
  export function checkClaudeStatus(exec?: Exec): Promise<AgentStatus>;
  export function checkCodexStatus(exec?: Exec): Promise<AgentStatus>;
  ```
- `ClaudeCliAgent`/`CodexCliAgent`: `checkStatus()`가 위 함수 호출. `FakeAgent`·`GateAgent`: public `status: AgentStatus = { state: "ok" }`, `checkStatus()`는 그 값 반환.

- [ ] **Step 1: 실패하는 테스트 작성** (`test/agents/status.test.ts`, 가짜 `exec`로)
  - `--version` failure "spawn" → `{ state: "missing" }`, hint에 `npm i -g @anthropic-ai/claude-code` / codex는 `npm i -g @openai/codex`
  - claude `auth status` stdout `{"loggedIn":true}` code 0 → `ok`; `{"loggedIn":false}` code 1 → `auth`, hint `터미널에서 claude auth login`
  - codex `login status` code 0 → `ok`; code 1 stdout "Not logged in" → `auth`, hint `터미널에서 codex login`
  - 어느 단계든 failure "timeout" → `error`, hint "확인 시간 초과"
  - claude 상태 출력이 JSON이 아니고 code ≠ 0 → `error`, hint에 stdout 앞 200자
  - 호출 인자 확인: `["--version"]`, `["auth","status"]`, `["login","status"]`
- [ ] **Step 2: 실행해 실패 확인** — `npx vitest run test/agents/status.test.ts` → FAIL (모듈 없음)
- [ ] **Step 3: 구현** — 위 Interfaces대로. `types.ts`의 `AgentConfig` 유니온 변경으로 생기는 타입 오류는 `model` 접근부만 맞춘다.
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npx vitest run test/agents` → PASS
- [ ] **Step 5: 커밋** — `[feat] 어댑터 상태 확인 계약과 CLI 로그인 판정`

### Task 2: OpenAI 호환 어댑터

**Files:**
- Create: `server/agents/openaiCompat.ts`
- Test: `test/agents/openaiCompat.test.ts` (가짜 HTTP 서버를 `127.0.0.1:0`에 띄움)

**Interfaces:**
- Consumes: Task 1 타입
- Produces:
  ```ts
  export const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:11434/v1";
  export const PROBE_TIMEOUT_MS = 5_000;
  export function normalizeBaseUrl(url: string): string;   // trim, 끝 "/" 모두 제거
  export function probeOpenAICompat(baseUrl: string, model?: string, fetchImpl?: typeof fetch): Promise<{ status: AgentStatus; models?: string[] }>;
  export class OpenAICompatAgent implements AgentAdapter {
    constructor(id: string, opts: { baseUrl: string; model: string; threadsDir: string; fetchImpl?: typeof fetch });
  }
  ```
- 대화 기록 파일 `<threadsDir>/<resumeId>.json` = `{ model: string; messages: { role: "system" | "user" | "assistant"; content: string }[] }`. resumeId는 `nanoid()`, 읽을 때 `/^[A-Za-z0-9_-]{1,64}$/` 아니면 error(경로 조작 방지).

- [ ] **Step 1: 실패하는 테스트 작성**
  - `normalizeBaseUrl("http://h:1/v1/ ")` → `"http://h:1/v1"`
  - probe: 서버 `/v1/models`가 `{data:[{id:"llama3"}]}` → model "llama3"면 `ok` + `models: ["llama3"]`; model "qwen"이면 `no_model`, hint `ollama pull qwen`; 연결 거부(닫힌 포트) → `unreachable`, hint에 `ollama serve`; 500 → `error`
  - run 첫 턴: 서버가 SSE `data: {"choices":[{"delta":{"content":"안"}}]}`, `...녕`, `data: [DONE]` → 이벤트 `status thinking`, `text_delta "안"`, `text_delta "녕"`, `final {text:"안녕", resumeId}`; 요청 본문 `model`, `stream: true`, `messages = [system, user]`; threadsDir에 파일 생성, messages 끝이 assistant "안녕"
  - run resume: 같은 resumeId로 두 번째 run → 요청 messages 길이 4(system,user,assistant,user), final resumeId 동일
  - resumeId 파일 없음 → `error` 이벤트(메시지에 "대화 기록 없음"), 요청 보내지 않음 (Review Focus 5)
  - resumeId `"../x"` → `error`
  - 서버 404 응답 본문 "model not found" → `error` 메시지에 `HTTP 404`와 본문
  - 서버가 델타 하나 보낸 뒤 소켓 파괴 → `error` 이벤트로 끝남, 기록 파일 미변경 (Review Focus 1)
  - `[DONE]` 없이 스트림 정상 종료 + 텍스트 있음 → `final`
  - signal abort → 반복이 끝나고 기록 파일 미변경
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/openaiCompat.test.ts` → FAIL
- [ ] **Step 3: 구현** — `fetch(`${baseUrl}/chat/completions`, { method:"POST", signal, body })`, 응답 본문을 `TextDecoder`로 줄 단위 분해, `data: ` 접두 줄만 JSON 파싱(파싱 실패 줄 무시). 기록 저장은 final 직전, 임시 파일 → rename. probe는 `AbortSignal.timeout(PROBE_TIMEOUT_MS)`, `/models` 응답 `data[].id`. `checkStatus()` = `probeOpenAICompat(baseUrl, model).status`.
- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS
- [ ] **Step 5: 커밋** — `[feat] OpenAI 호환 로컬 LLM 어댑터`

### Task 3: AgentRegistry (기본 + 사용자 등록, 상태 보관)

**Files:**
- Modify: `server/agents/registry.ts` (`loadAgentConfigs`·`createAdapter`·`checkAvailability` 대체), `server/paths.ts`, `test/server/paths.test.ts`
- Test: `test/agents/registry.test.ts` (기존 테스트 교체)

**Interfaces:**
- Consumes: Task 1·2
- Produces (`server/paths.ts`): `storagePaths(root, fake)` 반환에 `agentsFile`, `threadsDir` 추가 (값은 Global Constraints).
- Produces (`server/agents/registry.ts`):
  ```ts
  export class AgentInputError extends Error {}
  export type AdapterFactory = (cfg: AgentConfig) => AgentAdapter;
  export function defaultFactory(threadsDir: string): AdapterFactory;
  export function validateAgentInput(raw: unknown, adapterFixed?: AdapterKind): Omit<AgentConfig, "id" | "builtin" | "hidden"> | string;
  export class AgentRegistry {
    static load(opts: { builtinPath: string; userPath: string; factory: AdapterFactory }): Promise<AgentRegistry>;
    configs(): AgentConfig[];                 // builtin 먼저, 그다음 사용자 등록 순
    get(id: string): AgentConfig | undefined;
    adapters(): Record<string, AgentAdapter>; // 호출 시점 스냅숏 (새 객체)
    capabilities(id: string): AgentCapabilities; // openai-compat만 readFiles false
    status(id: string): AgentStatus | undefined;
    refresh(ids?: string[]): Promise<void>;   // 에이전트별 진행 중 Promise 공유
    add(raw: unknown): Promise<AgentConfig>;  // 저장 후 그 에이전트 refresh
    update(id: string, raw: unknown): Promise<AgentConfig>; // displayName·avatar·color·model·baseUrl·hidden만, adapter 무시
    test(raw: unknown): Promise<{ status: AgentStatus; models?: string[] }>;
  }
  ```
- 검증값: displayName 1~30자, avatar 1~8자, color `/^#[0-9a-fA-F]{6}$/`, model 1~100자(openai-compat 필수, CLI는 선택·빈 문자열이면 제거), baseUrl `http:`/`https:` URL(정규화 후 저장). id = displayName의 `[a-z0-9]` slug(없으면 "agent") + `-` + `nanoid(6)`. 실패는 `AgentInputError`(한국어 메시지).

- [ ] **Step 1: 실패하는 테스트 작성** (factory는 `FakeAgent` 반환, 임시 폴더)
  - 사용자 파일 없음 → `configs()`는 저장소 `agents.json`의 claude·codex, 둘 다 `builtin: true`
  - `add({displayName:"Llama 3", avatar:"🦙", color:"#123456", adapter:"openai-compat", baseUrl:"http://127.0.0.1:11434/v1/", model:"llama3"})` → 파일에 저장, baseUrl 끝 슬래시 제거, id가 `llama3-`로 시작, 새 registry를 load하면 그대로 보임 (Review Focus 2)
  - 검증 실패 각각 throw `AgentInputError`: 색 `"red"`, baseUrl `"ftp://x"`, openai-compat model 없음, adapter `"nope"`
  - `update(builtinId, …)` → `AgentInputError`; `update(id, {hidden:true, adapter:"claude-cli"})` → hidden 반영, adapter 불변
  - 사용자 파일 쓰기 실패(userPath를 존재하는 디렉터리로 지정) → `add` reject, `configs()` 길이 불변
  - 사용자 파일이 깨진 JSON → `load` reject, 메시지에 파일 경로 포함 (Review Focus 3)
  - `refresh()`를 동시에 두 번 → 각 어댑터 `checkStatus` 호출 1회 (Review Focus 4), 끝난 뒤 다시 부르면 다시 호출
  - `capabilities` openai-compat → `{readFiles:false}`, claude → `{readFiles:true}`
  - `defaultFactory`가 종류별로 `ClaudeCliAgent`·`CodexCliAgent`·`OpenAICompatAgent` 생성
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/registry.test.ts test/server/paths.test.ts` → FAIL
- [ ] **Step 3: 구현** — 사용자 파일 항목은 `validateAgentInput` + id 형식 검사를 통과해야 함(아니면 load reject, 경로 포함). 저장은 `userPath + ".tmp"` 쓰기 → `rename`, 성공 후 메모리 교체·어댑터 재생성. `test()`는 openai-compat이면 `probeOpenAICompat`, CLI면 `factory(cfg).checkStatus()`.
- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS
- [ ] **Step 5: 커밋** — `[feat] 에이전트 레지스트리: 사용자 등록·숨김·상태 보관`

### Task 4: SessionManager·서버 연결과 API

**Files:**
- Modify: `server/sessionManager.ts`, `server/main.ts`, `server/http.ts`, `server/agents/demo.ts`(FakeAgent 경유라 checkStatus ok), `test/server/helpers.ts`, `test/server/http.test.ts`, 기존 `SessionManager` 생성부
- Test: `test/server/http.test.ts`

**Interfaces:**
- Consumes: `AgentRegistry` (Task 3)
- `SessionManager` deps: `adapters`·`agentConfigs` 제거 → `agents: Pick<AgentRegistry, "configs" | "adapters">`. 실행 시작 시 `agents.adapters()`를 한 번 받아 runSession에 넘김(실행 중 수정 영향 없음).
- `buildApp` deps: `agentConfigs`·`availability` 제거 → `agents: AgentRegistry`.
- `test/server/helpers.ts`: `makeRegistry(adapters: Record<string, AgentAdapter>): Promise<AgentRegistry>` (factory = id로 조회, 임시 userPath), `makeManager(adapters)`는 정적 source로 유지.
- API 응답 항목 타입 (web도 사용, `server/types.ts`에 export): `export type AgentInfo = AgentConfig & { available: boolean; status: AgentStatus; capabilities: AgentCapabilities }`. 상태 미확인이면 `{ state: "error", hint: "확인 전" }`.

- [ ] **Step 1: 실패하는 테스트 작성** (`http.test.ts`, registry와 manager가 같은 어댑터 사용)
  - `GET /api/agents` → claude `status.state "ok"`, `available true`; codex FakeAgent `status = {state:"auth", hint:"x"}` 후 refresh된 목록에서 `available false`
  - `POST /api/agents` 유효 입력 → 200, 이후 GET에 포함 / 잘못된 색 → 400 + 한국어 메시지
  - `PATCH /api/agents/claude` → 400 / 사용자 에이전트 `{hidden:true}` → 200
  - `POST /api/agents/refresh` → 각 어댑터 checkStatus 재호출, 목록 반환
  - `POST /api/agents/test` openai-compat(가짜 서버 주소) → `{status:{state:"ok"}, models:[...]}`
  - `POST /api/sessions`: 시작 시점에 codex 상태를 auth로 바꿔두면(이전 refresh는 ok) → 400, 메시지 `Codex: x` (시작 전 재확인)
  - 숨긴 에이전트 참가 → 400; 같은 세션 후속 질문은 허용
  - openai-compat 참가 + referenceDir → 400 "로컬 LLM은 참고 폴더를 읽을 수 없습니다"
  - Origin `http://evil.example`로 `POST /api/agents` → 403
- [ ] **Step 2: 실패 확인** — `npx vitest run test/server` → FAIL
- [ ] **Step 3: 구현** — `main.ts`: `AgentRegistry.load({ builtinPath: agents.json, userPath: paths.agentsFile, factory: FAKE ? demoAdapter : defaultFactory(paths.threadsDir) })` → `await registry.refresh()` → 시작 로그는 상태 문구로 출력. 세션 시작·후속 검증은 `await agents.refresh(참가 id들)` 후 판정. `registry.ts` 오류는 `AgentInputError`만 400, 그 외 500.
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` → 전부 PASS
- [ ] **Step 5: 커밋** — `[feat] 에이전트 등록·재확인 API와 세션 시작 전 상태 확인`

### Task 5: 상태 줄과 선택 목록 사유 표시

**Files:**
- Create: `web/agentStatus.ts`, `web/components/AgentStatusBar.tsx`
- Modify: `web/api.ts`, `web/App.tsx`, `web/components/NewSessionForm.tsx`, `web/components/DuelForm.tsx`, `web/styles.css`
- Test: `test/web/agentStatus.test.ts`

**Interfaces:**
- Consumes: `AgentInfo` (Task 4)
- `web/api.ts`: `fetchAgents`, `refreshAgents(): Promise<AgentInfo[]>`, `addAgent(raw)`, `updateAgent(id, patch)`, `testAgent(raw): Promise<{ status: AgentStatus; models?: string[] }>` (AgentInfo는 server/types에서 import)
- `web/agentStatus.ts`:
  ```ts
  export function statusLabel(s: AgentStatus): string;          // Global Constraints 문구
  export function unavailableReason(a: AgentInfo, opts: { referenceDir: boolean }): string | null; // null=선택 가능; 참고 폴더+readFiles false → "참고 폴더 미지원"
  export function visibleAgents(list: AgentInfo[]): AgentInfo[]; // hidden 제외
  export const FOCUS_REFRESH_MIN_MS = 10_000;
  ```
- `AgentStatusBar` props: `{ agents: AgentInfo[]; refreshing: boolean; onRefresh(): void; onManage(): void }`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `statusLabel` 6개 state 문구
  - `unavailableReason`: ok → null; auth → "로그인 필요"; ok인 openai-compat + referenceDir true → "참고 폴더 미지원"
  - `renderToStaticMarkup(AgentStatusBar)`: 숨긴 에이전트 이름 없음; auth 에이전트는 `Codex: 로그인 필요 — 터미널에서 codex login` 형태(이름·문구·hint) 포함; ok 에이전트는 안내 줄 없음
- [ ] **Step 2: 실패 확인** — `npx vitest run test/web/agentStatus.test.ts` → FAIL
- [ ] **Step 3: 구현** — App: 사이드바 `navigation` 상단에 상태 줄, ↻는 `refreshAgents`, `window` `focus` 이벤트에서 마지막 확인 후 `FOCUS_REFRESH_MIN_MS` 지났으면 재확인. 폼에는 `visibleAgents`, ChatLog·StatusBar에는 전체 목록. 드롭다운 옵션은 `unavailableReason`이 있으면 `disabled` + ` (사유)`. NewSessionForm은 참고 폴더 입력 여부를 넘김. 첫 기본 선택은 선택 가능한 것 중에서.
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` → PASS
- [ ] **Step 5: 커밋** — `[feat] 사이드바 에이전트 상태 줄과 사용 불가 사유 표시`

### Task 6: 에이전트 관리 창

**Files:**
- Create: `web/components/AgentManager.tsx`
- Modify: `web/App.tsx`(⚙ → 열기, 저장 후 목록 갱신), `web/styles.css`
- Test: `test/web/agentManager.test.ts`

**Interfaces:**
- Consumes: Task 5 api·`statusLabel`, `DEFAULT_LOCAL_BASE_URL`은 웹에 상수 복제하지 말고 `server/agents/openaiCompat.ts`에서 import 하지 않는다(서버 모듈이 node 의존) → `web/agentStatus.ts`에 `DEFAULT_LOCAL_BASE_URL` 동일 값으로 두고 서버 테스트에서 두 값 일치를 검사.
- `AgentManager` props: `{ dialogRef: RefObject<HTMLDialogElement | null>; agents: AgentInfo[]; onChanged(list?: AgentInfo[]): void }`
- 순수 함수(같은 파일 export): `emptyDraft(kind: AdapterKind): Draft`, `draftToInput(d: Draft): unknown` — CLI는 빈 model 제거, openai-compat은 baseUrl·model 포함.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `emptyDraft("openai-compat").baseUrl === "http://127.0.0.1:11434/v1"`
  - `draftToInput` CLI + model "" → `model` 키 없음
  - render: builtin 항목에 수정·숨김 버튼 없음(잠금 표시), 사용자 항목에 "숨기기"(hidden이면 "다시 표시")
  - 서버 테스트에 `DEFAULT_LOCAL_BASE_URL` 두 값 일치 검사 추가
- [ ] **Step 2: 실패 확인** — `npx vitest run test/web/agentManager.test.ts` → FAIL
- [ ] **Step 3: 구현** — 네이티브 `dialog`(`showModal`). 목록: 아바타·이름·종류·모델·상태 문구·hint. 폼: 종류 select(Claude CLI / Codex CLI / 로컬 LLM), 이름·아바타·색(`input type=color`), 모델, 로컬 LLM이면 주소 + "연결 테스트"(결과 상태 표시, models가 오면 모델 입력을 `datalist` 선택지로). 저장 실패 메시지는 서버 오류 문구 그대로. 수정은 같은 폼 재사용(종류 select 비활성).
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` → PASS
- [ ] **Step 5: 커밋** — `[feat] 웹 에이전트 관리 창(추가·수정·숨김·연결 테스트)`

### Task 7: 실제 동작 확인과 기록

**Files:**
- Modify: `CHANGELOG.md`, `CLAUDE.md`(Gotchas), `scripts/smoke.ts`는 변경 없음

- [ ] **Step 1: 가짜 OpenAI 서버로 종단 확인** — scratchpad `.mts` 스크립트 하나: 가짜 OpenAI 서버(`/v1/models`, 스트리밍 `/v1/chat/completions`) + 임시 폴더의 `AgentRegistry`(`defaultFactory`) + `SessionManager` + `buildApp`. API로 로컬 LLM 에이전트 2개 등록 → 둘만으로 1라운드 회의 → `session_end done`과 결론 확인 → 후속 질문 1회에서 요청 messages가 이어 붙는지 확인. 실제 `data/`는 건드리지 않는다.
- [ ] **Step 2: 화면 확인** — `COMM_FAKE=1 PORT=4327` 서버 + 그 포트로 프록시한 vite, 헤드리스 Edge 스크린샷: 상태 줄(데스크톱·760px 이하), 관리 창은 DOM 덤프로 ⚙ 버튼·dialog 마크업 존재 확인.
- [ ] **Step 3: 실제 CLI 상태** — 실행 중인 dev 서버 재시작 후 `curl localhost:4317/api/agents`가 claude·codex `ok`인지 확인.
- [ ] **Step 4: 기록** — CHANGELOG 2026-12-18 `기능 추가` 항목, CLAUDE.md Gotchas: (1) 로컬 LLM resumeId = `data/llm-threads` 파일 키, 지우면 후속 질문은 전체 기록 폴백 (2) 에이전트는 삭제 없이 숨김(세션 기록 표시 보존) (3) `claude auth status`/`codex login status` 종료코드 1 = 로그아웃.
- [ ] **Step 5: 커밋** — `[docs] 에이전트 상태·등록 기록`
