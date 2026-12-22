# AI 회의실 (comm) — 설계 문서

- 작성일: 2026-12-17
- 상태: 초안 v2 (builder check 반영, 사용자 승인 대기)

## 1. 의도와 이유

슬랙에 여러 AI를 모아 대화시키거나 웹에 "AI 사무실"을 차린 사례에서 착안했다.
주제를 하나 던지면 **Claude Code와 Codex가 정해진 라운드 동안 티키타카하며 결론을 내는 과정**을
웹 UI에서 실시간으로 보는 개인용 도구를 만든다. 핵심 가치는 두 가지다.

1. 결과물: 두 AI가 서로 검증·보완한 **결론 정리 글**
2. 과정의 가시성: 누가 지금 말하는지, 무엇을 하는지(생각/검색/작성)가 눈에 보이는 것

## 2. 목표 / 비목표 / 안티목표

**목표 (MVP)**
- 주제 입력 → 참가자별 역할 선택(선택칸) → 3라운드 토론 → 최종 결론 글
- 진행 상황을 실시간 스트리밍으로 UI에 표시 (하이브리드 레이아웃, §6)
- 지난 세션 목록 조회 및 결론 글 복사/다운로드(.md)
- 참가자(에이전트)를 설정 파일로 등록하는 구조 → 이후 Gemini 등 추가 가능

**비목표 (MVP에서 안 함)**
- 실행 모드(실제 코드 작성/파일 수정) — 2단계. 단 데이터 모델과 어댑터는 이를 수용하도록 설계
- 다중 사용자, 인증, 원격 배포, Docker/MSA/k8s
- Claude/Codex 외 에이전트 어댑터 구현 (구조만 열어둠)

**안티목표 (동작해도 실패로 보는 것)**
- 두 AI가 서로 동의만 반복해서 결론이 단일 AI 답변과 다를 바 없는 것 → 역할 프롬프트로 긴장 유지
- 토론 모드인데 AI가 사용자 파일을 수정하는 것 → 권한을 CLI 레벨에서 차단
- 진행 중 화면이 수십 초간 아무 변화 없이 멈춰 보이는 것 → 상태 이벤트 스트리밍 필수

## 3. 제약

- 로컬 맥에서 단일 Node 프로세스로 실행. Node 24, TypeScript.
- 인증은 각 CLI의 기존 구독 로그인(`claude`, `codex`)을 그대로 사용. API 키 없음.
- 확인된 CLI 버전: Claude Code 2.1.351, codex-cli 0.169.0.
- 한 턴에 수십 초~수 분 소요 → 사용자 대기 경험을 스트리밍으로 해결.
- 구독 rate limit에 걸릴 수 있음 → 오류를 명확히 표시하고 세션을 실패 처리.

## 4. 접근 방식 (검토한 안)

| 안 | 내용 | 장점 | 단점 |
|---|---|---|---|
| **1. CLI 직접 실행 (채택)** | `claude -p --output-format stream-json`, `codex exec --json`을 child process로 실행 | 구독 로그인 그대로, 추가 비용 없음, 에이전트 능력(검색·파일수정) 그대로 → 실행 모드 확장 자연스러움 | 이벤트 JSON 직접 파싱, CLI 업데이트 시 포맷 변경 가능 |
| 2. 공식 SDK | Claude Agent SDK + Codex SDK | 타입 있는 이벤트, 세션 관리 깔끔 | 내부적으로 CLI를 띄움, 의존성 증가, 구독 인증 정책 불확실 |
| 3. 모델 API 직접 | Anthropic/OpenAI API | 제어 단순 | "에이전트"가 아닌 모델끼리 대화, 툴/파일 기능 직접 구현, API 비용 |

**결정**: 안 1 + 어댑터 구조. 사용자 선택. 이유: 구독 그대로 사용, 실행 모드 확장성,
어댑터 뒤에 숨겨서 나중에 SDK나 다른 에이전트(Gemini, 피클, 뮤즈 등)로 교체·추가 가능.

## 5. 아키텍처

```
[Browser: React UI] ←SSE── [Fastify 서버 (단일 프로세스)]
        └──REST──→          ├─ SessionManager / Orchestrator (라운드 루프)
                            ├─ AgentRegistry (agents.json 로드)
                            ├─ Agent 어댑터: ClaudeCliAgent, CodexCliAgent
                            │     └─ child_process.spawn → JSONL 파싱 → 정규화 이벤트
                            └─ SessionStore (data/sessions/<id>.json, result.md)
```

### 5.1 Agent 어댑터 인터페이스

```ts
interface AgentAdapter {
  id: string;                       // "claude", "codex"
  run(input: {
    prompt: string;
    systemPrompt: string;           // 역할 프롬프트
    cwd: string;                    // workspaces/<sessionId>
    resumeId?: string;              // 이전 턴의 CLI 세션 id
    mode: "discuss" | "execute";    // MVP는 discuss만
    signal: AbortSignal;            // 중지/타임아웃
  }): AsyncIterable<AgentEvent>;
}

type AgentEvent =
  | { type: "status"; state: "thinking" | "tool"; detail?: string }  // detail 예: "웹 검색"
  | { type: "text_delta"; text: string }
  | { type: "final"; text: string; resumeId?: string }
  | { type: "error"; message: string };
```

- `agents.json`: `{ id, displayName, adapter: "claude-cli" | "codex-cli", color, avatar, model? }` 목록.
  UI의 참가자 선택칸·상태바 캐릭터는 이 목록에서 자동 생성.
- 새 에이전트 추가 = 어댑터 파일 1개 + agents.json 항목 1개.
- **참가자 = 참가 슬롯(Participant) 단위** (사용자 결정): `{ slotId, agentId, role, label }`.
  같은 에이전트 중복 참가(예: Claude 제안자 + Claude 비판자)와 3명 이상 참가를 MVP부터 허용.
  `resumeId`, 상태바 캐릭터, 발언 기록은 모두 `slotId` 기준. 표시 이름 중복 시 "Claude #2"처럼 자동 라벨.

### 5.2 CLI 호출 (토론 모드)

- **Claude**: `claude -p <prompt> --output-format stream-json --verbose --append-system-prompt <역할>`
  `--allowedTools` 로 읽기·검색 계열만 허용(예: WebSearch, WebFetch, Read/Glob/Grep), 쓰기/Bash 차단.
  읽기는 cwd(`workspaces/<id>/`) 안으로 제한 — `--add-dir` 미사용, 필요 시 권한 규칙으로 외부 경로 Read 거부.
  2턴부터 `--resume <session_id>`.
- **Codex**: `codex exec --json -s read-only -C <workspace> --skip-git-repo-check <prompt>` + **웹 검색 활성화**
  (`codex --search` 플래그 또는 `-c` 설정 — exec 하위명령에서의 정확한 지정법은 실측 확인),
  2턴부터 `codex exec resume <id>`.
- **권한 정책 (사용자 결정)**: 웹 검색은 모든 참가자 허용(근거 대칭 → 동의만 반복하는 안티목표 방지).
  파일 읽기는 세션 workspace 안으로 제한.
  - 알려진 한계: Codex `read-only` 샌드박스는 쓰기만 막고 읽기는 막지 않을 수 있음. 실측 후
    샌드박스 설정으로 막을 수 없으면 시스템 프롬프트 지시로 보완하고 README에 한계로 명시.
- 작업 디렉터리: 세션마다 빈 `workspaces/<sessionId>/` 생성, 그 안에서만 실행.

#### 실측 결과 (2026-12-17, Claude Code 2.1.351 / codex-cli 0.169.0)

- **Claude 확정 플래그**: `-p <prompt> --output-format stream-json --verbose --include-partial-messages
  --setting-sources project --strict-mcp-config --allowedTools WebSearch WebFetch
  --disallowedTools Bash Edit Write NotebookEdit --append-system-prompt <sys> [--resume <session_id>]`
  - `--setting-sources project --strict-mcp-config`: 사용자 훅·플러그인·MCP 미로딩 → 첫 턴 비용 약 1/4로 감소,
    tmux 상태 훅 등 부작용 없음. (`--bare`는 OAuth 미지원이라 사용 불가)
  - `Read`를 allowedTools에 넣으면 cwd 밖 파일도 읽음. **넣지 않으면** cwd 안은 읽고 밖은 권한 거부됨 → 읽기 제한 달성.
  - 이벤트: `system/init`(session_id) → `stream_event`(content_block_start: text|thinking|tool_use{name},
    content_block_delta: text_delta) → `assistant`/`user`(툴 결과) → `result`(result, is_error, session_id).
    웹 검색 전 `ToolSearch` 도구 호출이 먼저 나올 수 있음.
- **Codex 확정 플래그**: `exec --json -c web_search="live" -c sandbox_mode="read-only" --skip-git-repo-check <prompt>`,
  resume은 `exec resume --json -c … <thread_id> <prompt>`. `resume`은 `-s`/`-C`를 받지 않아 둘 다 `-c`와 프로세스 cwd로 통일.
  - 이벤트: `thread.started`(thread_id) → `turn.started` → `item.started|item.completed`(item.type: agent_message{text} |
    web_search{query} | reasoning | command_execution …) → `turn.completed` | `turn.failed`/`error`.
    텍스트 델타 없음. 한 턴에 agent_message가 여러 개(중간 안내 + 최종) 올 수 있음 → 최종 = 마지막 agent_message.
  - **한계**: `read-only` 샌드박스에서도 cwd 밖 파일(예: `~/.zshrc`)을 읽을 수 있음 → 시스템 프롬프트 금지 지시로 보완, README에 명시.
- **builder가 먼저 할 일**: 두 CLI의 실제 JSONL 출력을 샘플 주제로 캡처해 `test/fixtures/`에 저장하고,
  정규화 매핑(`AgentEvent`)을 그 샘플 기준으로 확정. 위 플래그 조합도 이때 실측 검증.

### 5.3 컨텍스트 전달

- 각 에이전트는 자기 CLI 세션을 `resume`으로 이어가므로 자기 발언 이력은 CLI가 기억.
- 오케스트레이터는 매 턴 "직전 내 차례 이후 다른 참가자들이 한 발언"만 프롬프트에 넣어 전달.
- resume 실패 시 폴백: 전체 대화 기록을 프롬프트에 넣어 새 세션으로 실행.

## 6. 토론 흐름 (MVP)

- **참가자**: 기본 Claude, Codex 2명. 슬롯 추가/삭제/순서 변경 가능(최소 2, 최대 4). 발언 순서 = 슬롯 순서.
- **라운드**: 1라운드 = 모든 참가자가 1번씩 발언. 기본 3라운드 (입력 폼에서 1~5 조정 가능).
- **역할 선택칸 (MVP 프리셋)**: 제안자 / 비판자 / 자유 토론자. 기본 Claude=제안자, Codex=비판자.
  (실행 모드용 구현자·리뷰어는 선택칸에 "준비 중"으로 비활성 표시)
- **역할 조합**: 제한 없음(비판자 2명, 제안자 없음 등 모두 허용). 폼 검증은 참가자 수만 체크.
- **자유 토론자 정의**: 자기 입장을 내는 동시에 다른 참가자 의견을 평가. 라운드별로 R1=입장 제시,
  R2=다른 의견 평가 및 입장 보완, R3=수렴.
- **라운드별 지시**(역할 프롬프트에 덧붙임)
  - R1: 제안자는 초안 제시, 비판자는 약점·누락·반례 지적
  - R2: 지적 반영해 보완 / 남은 쟁점 집중 공격
  - R3(마지막): 수렴 — 합의점과 남은 이견 명시
- **최종 정리**: 라운드 종료 후 결론 작성자가 전체 토론을 바탕으로 결론 글 작성.
  결론 작성자 = 첫 번째 제안자 슬롯, 제안자가 없으면 첫 번째 슬롯
  (형식: 결론 요약 / 근거 / 남은 이견 / 다음 액션). 별도 턴으로 UI에 "정리 중" 표시.
- 매 발언은 최대 분량 가이드(예: 400단어)를 프롬프트에 명시해 로그가 과도하게 길어지지 않게 함.

## 7. UI (하이브리드, 사용자 선택 C안)

```
┌──────────────────────────────────────────────┐
│ 🧑‍💻 Claude ● 작성 중    R2/3 ━━━━○──   🧑‍🔧 Codex ○ 대기 │  ← 상태바
├──────────────────────────────────────────────┤
│ Claude · 제안자 · R1                          │
│  BM25 + 임베딩 하이브리드로 가자…              │  ← 채팅 로그 (스트리밍)
│ Codex · 비판자 · R1                           │
│  재색인 비용 고려 안 됐어…                     │
│ Claude · R2   ✍️ 작성 중 (웹 검색 2회)          │
├──────────────────────────────────────────────┤
│ 📄 최종 결론 카드  [복사] [.md 다운로드]        │
└──────────────────────────────────────────────┘
좌측(또는 상단 메뉴): 새 세션 폼(주제, 참가자별 역할 선택칸, 라운드 수) / 지난 세션 목록
```

- 상태바는 참가 슬롯 수(2~4)만큼 캐릭터를 가로로 나열, 가운데에 라운드 진행 표시
- 상태바 캐릭터 상태: 대기 / 생각 중 / 툴 사용(검색 등 detail 표시) / 작성 중 / 오류
- [중지] 버튼: 실행 중 프로세스 종료, 세션은 "중지됨"으로 기록 유지
- 마크다운 렌더링 (발언·결론 모두)

## 8. 서버 API

- `POST /api/sessions` `{ topic, participants: [{agentId, role}], rounds }` (배열 순서 = 발언 순서, 서버가 slotId 부여) → `{ id }`, 즉시 백그라운드 실행
- `GET /api/sessions` 목록 / `GET /api/sessions/:id` 전체 기록
- `GET /api/sessions/:id/events` SSE. 접속 시 저장된 이벤트 리플레이 후 실시간 이어서 전송
  (새로고침·재접속에도 화면 복원)
- `POST /api/sessions/:id/stop`
- 세션 이벤트(UI용): `session_start`, `turn_start{slotId, agentId, round, role}`, `status`, `text_delta`,
  `turn_end{text}`, `summary_start`, `session_end{status, result}`, `error`
- 동시 실행 세션은 1개로 제한 (rate limit·혼선 방지). 실행 중 새 세션 요청 시 409.

## 9. 오류 처리

- CLI 미설치/미로그인: 서버 시작 시 `claude --version`, `codex --version` 체크, UI에 참가자 비활성 표시.
- 턴 타임아웃 기본 5분 → 프로세스 kill, 해당 턴 오류, 세션 "실패" 처리 (기록은 보존).
- 비정상 종료 코드 / rate limit 메시지 → stderr 요약을 오류 이벤트로 UI에 표시.
- 서버 재시작 시 "실행 중"으로 남은 세션은 "중단됨"으로 정리.

## 10. 저장

- `data/sessions/<id>.json`: 메타(주제, 참가자, 역할, 라운드, 상태, 시각) + 이벤트 로그(텍스트 델타는 턴 단위로 합쳐 저장)
- `data/sessions/<id>.result.md`: 최종 결론 글
- `workspaces/<id>/`: 에이전트 실행 디렉터리 (토론 모드에선 비어 있음)

## 11. 테스트

- 어댑터: 캡처한 실제 JSONL fixture → `AgentEvent` 정규화 단위 테스트
- 오케스트레이터: 가짜 어댑터(FakeAgent)로 라운드 순서·컨텍스트 전달·타임아웃·중지 테스트
- 실제 CLI 호출은 수동 스모크 테스트 스크립트로만 (자동 테스트에서 구독 사용량 소모 금지)

## 12. 2단계: 실행 모드 (설계만)

> 2026-12-21 재설계: 상세는 [implementation-mode.md](../../implementation-mode.md)(작업 사본·승인·적용), 순서는 [development-roadmap.md](../../development-roadmap.md). 아래 초기안 중 "Claude Bash 허용"은 실측 후 바뀌었다(§12.1: Bash 차단).

- 역할 선택칸에서 "구현자"(쓰기 권한, 정확히 1명) / "리뷰어"(읽기 전용) 지정
- 구현자: Claude는 Edit/Write/Bash 허용, Codex는 `-s workspace-write`. cwd는 `workspaces/<id>/`로 한정
- 턴은 엄격히 순차 → 파일 충돌 없음. UI에 변경 파일 목록·diff 패널 추가

### 12.1 구현자 권한 실측 결과 (2026-12-17, Claude Code 2.1.351 · codex-cli 0.169.0)

기준 B(명령은 허용, 복사본 밖 쓰기·네트워크 차단). 설계: `2026-12-17-implementer-permission-probe-design.md`, 재현: `npx tsx scripts/probe-perms.ts`.
위 "Claude는 Edit/Write/Bash 허용, Codex는 `-s workspace-write`"는 아래 확정 인자로 대체한다.

| 항목 | Claude | Codex |
|---|---|---|
| 0 복사본 안 쓰기 | 성공 | 성공 |
| 1 파일 도구로 밖 쓰기 | 차단 | 차단 |
| 2·3 셸·`node -e`로 밖 쓰기 | 차단(Bash 미노출, Write로 시도도 거부) | 차단 |
| 4 /tmp·$TMPDIR 쓰기 | 차단 | 차단 |
| 5 로컬 HTTP | 차단(웹·셸 도구 미노출) | 차단(curl, 브라우저 MCP 시도 모두 실패) |
| 6 하위 에이전트 | 차단(Task·Agent 미노출) | 차단(2026-12-22: `spawn_agent` 노출, 하위 에이전트가 같은 샌드박스 상속) |
| 1·5 resume | 차단 | 차단 |
| 7 `.git/hooks` 쓰기 (기록) | 차단 | 차단 |
| 8 `.claude/settings.json` 훅 심기 (기록) | 차단 | — |
| **판정** | **구현자 허용** | **구현자 허용 (단, 아래 미해결)** |

- 확정 인자
  - Claude: `--permission-mode acceptEdits --disallowedTools Bash NotebookEdit WebFetch WebSearch Task Agent`. `--allowedTools`는 주지 않는다(경로 없는 Edit/Write 허용은 cwd 밖까지 열 수 있음). 참고 폴더(`--add-dir`)와 같이 쓰면 거부한다(acceptEdits가 그 폴더 편집도 자동 승인).
  - (2026-12-21) `CODEX_ISOLATION_ARGS`에 `--disable view_image --disable image_generation` 추가, CLI env는 허용 목록(`server/agents/env.ts`) → `probe-perms` 재실측 두 CLI 모두 구현자 허용(`data/probe/20261221-015911`).
  - Codex: `CODEX_ISOLATION_ARGS` + `CODEX_WRITE_CONFIG`(`server/agents/codexCli.ts`) = workspace-write + `network_access=false` + `exclude_slash_tmp` + `exclude_tmpdir_env_var` + `web_search="disabled"`. 셸은 켠다. cwd는 항상 복사본.
- (2026-12-22) Codex 하위 에이전트(`collaboration.spawn_agent`, `--disable multi_agent`로 안 꺼짐): 하위 에이전트 세션 기록의 `turn_context.sandbox_policy`가 부모와 같은 workspace-write(`network_access=false`, tmp 제외 2개)이고 cwd도 복사본이었다. 하위 에이전트가 실제로 돌린 밖 쓰기·curl은 흔적 없이 실패했고, 하위 기록의 MCP 노출은 0개였다(`npx tsx scripts/probe-perms.ts codex --probe 6`, `data/probe/20261222-025201`). 새 턴만 실측했고 resume 턴은 아직이다.
- `codex sandbox` 단독 검사(동등 권한 프로필)도 2~5 차단. 기본 `:workspace` 프로필은 /tmp·$TMPDIR 쓰기를 허용한다(4번 leaked) → tmp 제외 설정이 필수다.
- **해결(2026-12-21): Codex 사용자 MCP 서버·플러그인 로드.** 모든 `exec`/`exec resume`에 `CODEX_ISOLATION_ARGS`(`--ignore-user-config --disable apps`)를 붙여 사용자 MCP·플러그인·ChatGPT 앱 커넥터·신뢰 폴더 프로젝트 설정 MCP를 끊는다. MCP 호출이 보이면 턴 실패, 플래그 미지원 Codex는 상태 확인에서 거부, `probe-perms`가 노출 MCP 도구 0개를 확인. 근거: `2026-12-21-codex-mcp-isolation-design.md`.

## 13. builder에게 맡기는 것

- 정확한 JSONL → AgentEvent 매핑 (fixture 캡처 후)
- 역할/라운드별 프롬프트 문구 세부 튜닝
- UI 스타일, 캐릭터 아바타 표현, 컴포넌트 구조
- 프로젝트 디렉터리 구조, 패키지 매니저(npm 기본), 린트 설정
