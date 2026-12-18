# 에이전트 상태 확인 · 웹 등록 · 로컬 LLM 어댑터 — 설계

## 의도

1. claude·codex CLI가 설치돼 있어도 로그아웃이면 회의 시작 후 첫 발언에서야 실패한다. 지금은 서버 시작 때 `--version`만 보고, 재시작 전엔 갱신도 안 되며, 화면엔 "(사용 불가)"만 나온다. → 무엇이 왜 안 되고 무엇을 하면 되는지 화면에서 바로 보이게 한다.
2. 같은 CLI의 모델 변형(Claude Opus / Haiku 등)과 로컬 LLM(Ollama, LM Studio)을 웹에서 간단히 등록해 회의에 넣고 싶다.
3. 이후 Gemini 등 다른 종류가 와도 화면·서버 코드를 고치지 않고 어댑터 하나로 붙도록, 상태 확인을 어댑터 계약에 넣는다.

## 목표 / 비목표 / 안티골

- 목표: 설치·로그인·연결 상태 구분 표시와 해결 안내, 수동·자동 재확인, 회의 시작 전 재확인 / 웹에서 에이전트 추가·수정·숨김 / OpenAI 호환 HTTP 어댑터(스트리밍)
- 비목표: 클라우드 API 키 처리(Gemini API 등, 다음), 화면에서 CLI 로그인 실행, 로컬 LLM의 파일 읽기·도구 사용
- 안티골: 상태 확인에 모델 사용량이 드는 것 / 서버 시작이 느려지는 것 / 등록 데이터가 저장소 `agents.json`과 섞여 커밋되는 것 / 에이전트를 지워서 기존 세션 기록이 깨지는 것

## 접근

| 안 | 내용 | 판단 |
|---|---|---|
| A. 어댑터가 `checkStatus()` 구현 + 동적 레지스트리 (선택) | 종류별 확인·실행을 어댑터가 가짐, 서버·UI는 레지스트리와 결과만 사용 | 새 종류는 어댑터 파일 + 폼 필드 정의로 끝남 |
| B. registry에 종류별 분기 | 지금 `ADAPTER_COMMANDS` 확장 | HTTP 어댑터가 오면 분기가 비대해짐 |
| C. 등록은 `agents.json` 직접 수정 안내 | UI 없음 | 웹 등록 요구 미충족 |

로컬 LLM 맥락 유지 방식:

| 안 | 판단 |
|---|---|
| a. 어댑터가 대화 기록을 파일로 보관하고 그 키를 `resumeId`로 돌려줌 (선택) | CLI와 같은 resume 흐름을 그대로 탐. 서버 재시작 후 후속 질문도 이어짐. 파일이 없으면 기존 폴백(전체 기록 프롬프트)이 동작 |
| b. 매 턴 전체 기록 프롬프트 | runSession에 어댑터 종류 분기가 생기고 결론·후속 흐름이 달라짐 |

## 설계

### 1. 계약 (`server/types.ts`)

```ts
type AgentStatus =
  | { state: "ok" }
  | { state: "missing" | "auth" | "unreachable" | "no_model" | "error"; hint: string };

type AgentConfig = {
  id; displayName; color; avatar;
  builtin?: boolean;   // 저장소 agents.json 출신 → 수정·숨김 불가
  hidden?: boolean;
} & (
  | { adapter: "claude-cli" | "codex-cli"; model?: string }
  | { adapter: "openai-compat"; baseUrl: string; model: string }
);

interface AgentAdapter { id; run(...); checkStatus(): Promise<AgentStatus> }
```

UI는 모르는 state도 빨간 점 + `hint`로 표시한다.

`capabilities`: CLI는 `readFiles: true`, openai-compat은 `false`. 레지스트리가 adapter 종류로 결정한다(설정값 아님).

### 2. 상태 확인 방법 (실측 2026-12-18, claude 2.1.352 / codex 0.169)

- CLI 공통: `<cmd> --version` 실패 → `missing`(설치 안내). 각 명령 10초 제한, 넘으면 `error`.
- Claude: `claude auth status` JSON `loggedIn: false`(종료코드 1) → `auth`, hint `터미널에서 claude auth login`.
- Codex: `codex login status` 종료코드 ≠ 0("Not logged in") → `auth`, hint `터미널에서 codex login`.
- openai-compat: `GET {baseUrl}/models` (5초 제한) 연결 실패 → `unreachable`(hint "로컬 LLM 서버가 꺼져 있음 — 예: ollama serve"), 목록에 model 없음 → `no_model`(hint `ollama pull <model>` 형태), 그 외 비200 → `error`.
- 모두 사용량 없음, CLI는 0.1초 내. 데모 어댑터는 항상 `ok`.

### 3. OpenAI 호환 어댑터 (`server/agents/openaiCompat.ts`)

- `POST {baseUrl}/chat/completions`, `stream: true`, SSE `data:` 줄의 `choices[0].delta.content` → `text_delta`, `[DONE]`/스트림 종료 → `final`(누적 텍스트). `signal`로 fetch 중단.
- 대화 기록: `messages`(system + user/assistant)를 `<threadsDir>/<resumeId>.json`에 저장. 첫 턴은 새 id(nanoid) 생성, resume 시 파일을 읽어 이어 붙임. 파일 없음·깨짐 → `error` 이벤트(→ runSession 기존 폴백이 전체 기록으로 새로 시작). final 후에만 기록 저장(실패 턴은 기록 오염 없음).
- threadsDir: 실제 `data/llm-threads`, 데모 `data/demo-llm-threads` (`storagePaths`에 추가).
- 비200 응답은 본문 앞부분을 담아 `error`.

### 4. 레지스트리·저장 (`server/agents/registry.ts` → `AgentRegistry` 클래스)

- 기본: 저장소 `agents.json`(builtin). 사용자 등록: `data/agents.json`(데모는 `data/demo-agents.json`). 두 목록을 합친 것이 전체.
- 메서드: `list()`, `get(id)`, `adapter(id)`, `add(input)`, `update(id, patch)`, `setHidden(id, bool)`, `status(id)`, `refresh(ids?)`, `test(config)`(저장 전 연결 테스트).
- 쓰기 규칙: 파일 저장(임시 파일 → rename)이 성공한 뒤에만 메모리 목록을 바꾼다(SessionStore와 같은 원칙).
- 삭제 없음 → 숨김. 숨긴 에이전트는 선택 목록에서 빠지고, 기존 세션 화면 표시(아바타·색)는 그대로.
- id: 표시 이름 기반 slug + 짧은 nanoid. adapter 종류는 생성 후 변경 불가(수정 시 무시).
- 수정 시 그 에이전트 어댑터를 새로 만든다. 이미 돌고 있는 세션은 시작 때 받은 어댑터를 계속 쓴다(SessionManager가 실행 시작 시 어댑터 맵을 스냅숏).
- 상태 보관: 에이전트별 최신 상태 + 확인 시각. `refresh`는 진행 중 확인이 있으면 그 Promise를 공유. 시작 시 1회 전체 확인(지금 `checkAvailability` 대체). 추가·수정 직후 그 에이전트 확인.
- 검증: displayName 1~30자, avatar 1~8자, color `#rrggbb`, model 1~100자(openai-compat 필수), baseUrl은 `http(s)://`로 시작하는 URL만. 끝의 `/`는 제거.

### 5. HTTP API (`server/http.ts`)

- `GET /api/agents` → `[{ ...config, capabilities, status }]` (숨김 포함, UI가 거름). 기존 `available`은 `status.state === "ok"`로 유지.
- `POST /api/agents` 추가, `PATCH /api/agents/:id` 수정·숨김(`hidden`), builtin이면 400.
- `POST /api/agents/refresh` 전체 재확인 → 목록 반환.
- `POST /api/agents/test` 저장 안 된 설정으로 상태 확인 → `{ status, models? }` (openai-compat은 `/models` 목록을 함께 돌려줘 폼에서 고르게 함).
- `POST /api/sessions`·followups: 참가 에이전트만 재확인 → ok 아니면 400 + `이름: hint`. 숨김 에이전트로 새 세션 시작은 거부(후속 질문은 허용). 참고 폴더가 있는데 `readFiles: false` 에이전트가 있으면 400("로컬 LLM은 참고 폴더를 읽을 수 없습니다").
- 기존 Host·Origin 로컬 검사가 새 쓰기 API에도 그대로 적용된다(외부 사이트가 에이전트를 등록하는 경로 차단).

### 6. 화면

```
┌ 사이드바 ───────────────────┐
│ ● Claude ● Codex ● Llama3 ↻ ⚙ │   ← 숨김 제외, 초록=ok / 빨강=그 외
│ Codex: 로그인 필요 — codex login │   ← 문제 있는 것만 한 줄씩
│ [새 세션] ...                  │
```

- ↻ 재확인. 창이 다시 포커스되면 자동 재확인(10초 간격 제한).
- ⚙ → 에이전트 관리 `dialog`: 목록(상태·안내·수정·숨김/표시 토글, builtin은 잠금 표시) + "추가" 폼.
- 추가 폼: 종류(Claude CLI / Codex CLI / 로컬 LLM) → 이름·아바타·색 + 종류별 필드. CLI는 모델(선택 입력, 비우면 CLI 기본값). 로컬 LLM은 주소(기본 `http://127.0.0.1:11434/v1`)·모델 + "연결 테스트" 버튼 → 성공 시 모델 목록을 선택지로 채움. 저장 전 테스트는 필수 아님.
- 참가자 드롭다운: 숨김 제외, 사용 불가 항목은 사유 표시 "(로그인 필요)", "(미설치)", "(연결 안 됨)", "(모델 없음)". 참고 폴더 입력 시 로컬 LLM 항목 비활성 + 사유 "(참고 폴더 미지원)".

## 빌더에게 맡김 (내 판단으로 정한 것 포함)

- 상태 줄·dialog 세부 스타일은 기존 `styles.css` 톤, 모바일 사이드바 dialog 안에서도 동일 표시.
- 로컬 LLM 턴 시간 제한은 기존 턴 타임아웃 그대로.
- 테스트: 레지스트리(저장 실패 시 메모리 불변, 숨김, builtin 보호, refresh 중복 방지), 상태 판정(spawn·fetch 결과 주입), openai-compat 스트림 파싱·기록 저장/이어하기·파일 없음 폴백(로컬 가짜 HTTP 서버), API 검증. 실제 CLI·LLM 호출 없음.
- 실제 확인: Ollama가 설치돼 있으면 스모크로 1회 확인, 없으면 가짜 서버로만 검증하고 그 사실을 보고.
