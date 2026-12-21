# 발언별 도구 사용 기록 설계 (읽은 파일·실행한 명령 보기)

- 작성: 2026-12-22. 메모의 후보 ⓕ "에이전트 터미널 읽기 전용 실시간 패널"을 발언 카드 단위로 좁힌 것.

## 의도

사용자는 토론 중 AI가 **어떤 파일을 읽고 어떤 명령을 돌리는지** 보고 싶다. 지금은 상단 `StatusBar`에 슬롯별 한 줄 상태(생각 중 / 🔎 웹 검색)만 보이고, 어댑터가 CLI 출력에서 나머지를 버린다. 발언마다 "이 주장을 하기 전에 뭘 봤나"를 확인할 수 있어야 한다.

## 목표 / 비목표 / 반목표

- 목표: 각 발언 카드 아래에 접는 목록 "▸ 도구 N건 · 파일 a · 명령 b · 웹 c". 펼치면 호출을 순서대로 표시(대상 + 진행/성공/실패·종료 코드). 발언 중에는 실시간으로 늘어난다. 세션 기록에 저장돼 끝난 세션·재접속에서도 보인다. Claude·Codex 모두 지원.
- 비목표: 명령 출력·파일 내용 표시, 터미널형 독립 패널(B안, 같은 이벤트로 나중에 얹을 수 있음), 근거 링크 패널과 연결, 로컬 LLM(도구 없음), 실행 모드(구현자) 전용 표시.
- 반목표: 도구 기록 읽기 실패로 토론 턴이 실패하는 것. 명령·경로 문자열을 HTML/마크다운으로 렌더링하는 것(텍스트로만). 저장 용량 폭증(대상 문자열은 자른다).

## 접근

화면 배치(사용자 선택: **A**)

| 안 | 내용 | 판단 |
|---|---|---|
| **A. 발언 카드 안 접는 목록** | 호출을 발언에 붙여 기본 접힘 | **채택**. 어떤 발언이 무엇을 근거로 했는지 바로 연결. 지난 세션도 그대로 |
| B. 참가자별 터미널 패널 | 하단 독에 시간순 스트림 | 발언과 연결이 약하고 공간 차지. 데이터는 같아 나중에 추가 가능 |
| C. CLI 원본 JSONL 표시 | 원본 그대로 | 프롬프트 전문·잡음 → 정작 "뭘 읽었나"가 안 보여 제외 |

Codex 명령 출처(사용자 선택: **① 실시간 기록 파일 추적**)

Codex는 명령을 주로 code mode(JS `tools.exec_command`)로 돌려 `exec --json`에 `command_execution`이 나오지 않는다(0.169 실측). 호출은 세션 기록 `~/.codex/sessions/**/rollout-*-<threadId>.jsonl`에만 있다.

| 안 | 내용 | 판단 |
|---|---|---|
| **① 턴 중 기록 파일 1초 간격 추적** | 새로 붙은 줄만 읽어 실시간 표시 | **채택**. Claude와 같은 경험. 내부 형식 의존 → 실패 시 안내만 하고 진행 |
| ② 턴 끝난 뒤 한 번 읽기 | 단순 | 발언 끝나야 보임 |
| ③ 웹 검색만 | 가장 단순 | Codex 명령이 거의 안 보임 |

## 설계

**1. 이벤트 (`server/types.ts`)**
- `AgentEvent`에 추가: `{ type: "tool_start"; callId: string; kind: ToolKind; target: string }`, `{ type: "tool_end"; callId: string; ok: boolean; exitCode?: number }`, `{ type: "tool_notice"; message: string }`(기록을 못 읽음 등).
- `ToolKind = "read" | "search" | "command" | "web" | "other"`.
- `SessionEvent`에는 같은 모양 + `slotId`. `runSession`의 `speak()`가 `status`처럼 slotId를 붙여 emit한다. 저장은 다른 이벤트와 같은 규칙이다(저장 실패 시 세션 실패, `storageFailed`). `text_delta`처럼 빼지 않는다: 그래야 재접속·지난 세션 복원이 리플레이만으로 된다.
- `target`은 최대 500자로 자르고 줄바꿈은 그대로 둔다(화면에서 `pre-wrap`).

**2. Claude (`mapClaudeLine`)**
- 소스: `type: "assistant"` 메시지의 `content[]` 중 `tool_use`(`id`, `name`, `input`). `stream_event`의 `content_block_start`에는 input이 비어 있으므로 쓰지 않는다(지금의 `status` 표시는 유지).
- 매핑: `Read`→read(`file_path`), `Grep`→search(`pattern` + ` in <path>`), `Glob`→search(`pattern`), `WebSearch`→web(`query`), `WebFetch`→web(`url`), `Bash`→command(`command`, 토론 모드에선 차단되지만 거부도 기록), 그 외→other(이름). `ToolSearch`는 숨긴다(기존 `HIDDEN_TOOLS`).
- 매퍼는 절대경로 그대로 낸다(referenceDir를 모름). 참고 폴더 안 경로는 화면에서 상대경로로 줄여 보여준다(경로 구분자 단위로 판정, `/ref`와 `/ref2` 같은 단순 접두사 비교 금지).
- 종료: `type: "user"` 메시지의 `tool_result`(`tool_use_id`, `is_error`) → `tool_end{ ok: !is_error }`.
- 같은 `tool_use.id`가 두 번 오면 한 번만 낸다(매퍼 상태).

**3. Codex**
- 출처를 하나로 정한다(중복 방지): **명령은 기록 파일만**, **웹 검색은 `exec --json`의 `web_search` 항목만**(→ web, `query`가 비면 "웹 검색"). `exec --json`의 `command_execution`은 무시한다(같은 호출이 기록 파일에도 남음).
- 기록 파일 추적기(`server/agents/codexRollout.ts`, 새 파일):
  - threadId: resume면 시작 전에 알고 있음, 새 스레드면 `thread.started`에서 받는다. `$CODEX_HOME`(없으면 `~/.codex`)`/sessions` 아래에서 `-<threadId>.jsonl`로 끝나는 파일을 찾는다(못 찾으면 다음 폴링에 다시).
  - 시작 오프셋: resume면 **CLI 실행 전** 파일 크기(이전 턴 기록을 이번 발언에 넣지 않기 위해). 새 스레드면 0.
  - 1초마다 오프셋 이후 바이트를 읽고, 완성된 줄(개행으로 끝난)만 파싱한다. 남은 반 줄은 다음 폴링으로.
  - 해석(`response_item.payload`): `custom_tool_call`(name `exec`, JS) → JS 안 문자열 리터럴 중 `cmd` 값 후보를 뽑아 명령마다 tool_start(command). 못 뽑으면 JS 원문 한 건. `function_call`(`exec_command`·`shell` 등) → arguments의 `cmd`/`command`. `local_shell_call` → `action.command`. 그 외 도구(collaboration 등) → other(이름).
  - 종료: `custom_tool_call_output`/`function_call_output`의 `call_id` 매칭. 출력 안 JSON 청크의 `exit_code`를 명령 순서대로 매칭, 못 찾으면 `ok: true`, exitCode 없음.
  - 끝: 어댑터는 runCli가 final을 내기 직전(프로세스 종료 후) 마지막으로 한 번 더 읽고 남은 이벤트를 먼저 내보낸 뒤 final을 낸다. error·abort면 추적만 멈춘다.
  - 실패(파일 못 찾음 30초 초과, 읽기 오류, 인식 못 한 형식이 연속): `tool_notice` "Codex 실행 기록을 읽지 못해 명령 목록이 빠졌을 수 있음" 한 번. 턴은 계속.
- 어댑터 구조: `CodexCliAgent.run`이 runCli 이벤트와 추적기 이벤트를 하나의 큐로 합쳐 낸다. 기존 `preferLastError`·MCP 감시 동작은 그대로.

**4. 화면**
- `ViewMessage.tools?: { callId; kind; target; state: "running" | "ok" | "fail"; exitCode? }[]`, `notice?: string`. `reduceView`: `tool_start`/`tool_end`/`tool_notice`를 슬롯의 열린 메시지(`patchOpen`)에 붙인다. 열린 메시지가 없으면 버린다. `session_end`에서 running 남은 건 그대로 둔다(중단 표시는 하지 않음, 단순화).
- `ChatLog`: 메시지에 `tools`나 `notice`가 있으면 본문 아래에 `<details className="tools">`. 요약 "도구 N건 · 파일 a · 명령 b · 웹 c"(0인 종류 생략, read+search=파일). 목록은 아이콘(📄 read, 🔍 search, ⌘ command, 🌐 web, • other) + 고정폭 텍스트 + 상태(⏳ / ✓ / ✗ 코드). 기본 접힘, 펼친 상태는 네이티브 details가 들고 있다(세션 키가 바뀌면 초기화).
- 텍스트는 React 텍스트 노드로만 렌더링(SafeMarkdown 거치지 않음, 링크·이미지 없음).
- 결론(summary) 카드에도 같은 목록(결론 정리 중 도구 사용).

**5. 재접속·재시도**
- 저장된 이벤트를 리플레이하므로 별도 합성 불필요.
- resume 폴백(`text_delta replace`)으로 같은 턴을 다시 시작해도 앞선 시도의 호출 기록은 남긴다(실제로 일어난 일).

## 테스트
- 매퍼 단위: Claude `assistant`/`user` 줄 → tool_start/tool_end, 중복 id, ToolSearch 숨김. Codex `web_search`.
- 추적기 단위: 임시 `CODEX_HOME`에 기록 파일을 써 가며 폴링 — 반 줄, resume 오프셋(이전 턴 무시), code mode JS에서 명령 추출(단일 `{cmd:'..'}`, 배열 반복), 출력 exit_code 매칭, 파일 늦게 생김, 못 찾음 → notice.
- 리듀서 단위: 열린 메시지에 붙음, 다른 슬롯 영향 없음, 독립 라운드 동시 슬롯.
- 실 CLI 확인: `npx tsx scripts/smoke.ts`로 참고 폴더 토론 1회 → 헤드리스 Edge 스크린샷으로 카드 목록 확인(CLAUDE.md 규칙).

## 빌더에게 남긴 것
- JS에서 `cmd` 추출 정규식 세부, 아이콘·CSS, 큐 합치기 구현 방식, `FakeAgent`(데모)에 도구 이벤트 몇 개 추가해 데모로 보이게 할지(권장).
