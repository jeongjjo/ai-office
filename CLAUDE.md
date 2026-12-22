# comm — AI 회의실

- 스펙: `docs/superpowers/specs/2026-12-17-ai-roundtable-design.md`, 계획: `docs/superpowers/plans/2026-12-17-ai-roundtable.md`
- 검증: `npm run typecheck && npm test` (실제 CLI 호출 없음). 실제 CLI 확인은 `npx tsx scripts/smoke.ts`. 구현자 권한 실측은 `npx tsx scripts/probe-perms.ts [claude|codex] [--sandbox-only]` (`--sandbox-only`는 사용량 없음, 결과 `data/probe/<ts>/result.json`). 토론 모드(참고 폴더) 읽기 범위·env 실측은 `npx tsx scripts/probe-discuss.ts [claude|codex]` (결과 `data/probe/discuss-<ts>/result.json`).
- CHANGELOG: 루트 `CHANGELOG.md`

## 회의 화면

- `web/components/SafeMarkdown.tsx`는 항상 `remark-gfm`을 적용하고 이미지 요청을 차단한다. 표 작성 지침은 `server/orchestrator/prompts.ts`에 있다.
- `MarkdownCard.tsx`가 발언과 결론의 원문 보기·복사를 담당한다. 각 카드가 상태를 따로 관리하며 `web/App.tsx`의 세션 키가 바뀌면 초기화된다.
- `ChatLog.tsx`는 채팅 영역과 내부 콘텐츠 크기를 관찰한다. 하단까지 **40px 미만**일 때만 따라가며 메시지 간격은 14px이다.
- 모바일 사이드바는 네이티브 `dialog`를 사용한다. 화면 전환 기준인 760px은 `web/App.tsx`와 `web/styles.css`에서 함께 관리한다.
- 검증 범위는 [변경 기록](CHANGELOG.md#회의-화면-개선), 전후 화면은 [screenshots](screenshots/)에서 확인할 수 있다.

## Gotchas (실측)

- Claude `--allowedTools`에 `Read`를 넣으면 cwd 밖도 읽힌다. 빼야 cwd 밖 읽기가 거부된다.
- Claude headless는 `--setting-sources project --strict-mcp-config` 없으면 사용자 훅/플러그인이 매 턴 돌고 비용 4배. `--bare`는 OAuth 미지원이라 못 씀.
- `codex exec resume`은 `-s`/`-C`를 받지 않는다 → `-c sandbox_mode=...` + 프로세스 cwd로 통일.
- 프롬프트는 stdin으로 넘긴다(argv 한도 E2BIG 회피). Claude는 `-p`만 주고 stdin, Codex는 `exec`/`exec resume`의 PROMPT 자리에 `-`. 시스템 프롬프트는 인자 유지.
- 종료 이벤트(`session_end`)는 runSession이 emit해도 SessionManager가 버리고 `store.finish`가 저장·전파한다(저장 확정 전 완료 표시 방지). 새 종료 경로를 만들면 finish를 거쳐야 한다.
- `COMM_FAKE=1` 데모 서버는 `data/demo-sessions`·`workspaces/demo`를 쓴다(실제 기록과 분리).
- AI 출력 마크다운은 반드시 `web/components/SafeMarkdown.tsx`로 렌더링한다(이미지 자동 로드 = 데이터 유출 경로).
- Codex `read-only` 샌드박스는 셸 명령 실행을 막지 않는다. 참고 폴더 없을 때만 `--disable shell_tool --disable unified_exec`(Codex는 셸로만 파일을 읽으므로 참고 폴더가 있으면 켜야 함).
- 서버는 저장소 잠금(경로 해시로 정한 127.0.0.1:40000~49999 포트 독점, `server/lock.ts`)을 잡은 뒤에만 `markInterrupted`·`reconcileResults`를 돈다. PID 파일 잠금은 생성~기록·회수 경쟁이 있어 버렸다. 무관한 프로그램이 그 포트를 쓰면 잠긴 것으로 보인다.
- 주제는 Claude `--append-system-prompt` 인자에 들어가므로 4000자 상한(`MAX_TOPIC_LENGTH`)을 지킨다. 가변 길이 입력을 인자로 넘기는 코드를 새로 만들지 말 것.
- SSE 클라이언트는 연결이 열릴 때마다 상태를 리셋하고 리플레이로 재구성한다(크래시 후 seq가 되돌아갈 수 있음). seq 중복 제거는 한 연결 안에서만 유효하다.
- Codex JSONL `error`는 재연결 중에도 나온다 → 턴 실패가 아니다. 실패는 `turn.failed`나 final 없는 종료로만 확정한다.
- `runCli`는 final을 프로세스 종료 후에 내보낸다(유예 15초). 소비자가 final 직후 멈춰도 CLI 정리 작업(세션 저장)이 끊기지 않게 하려는 것이다.
- 결론 요청 판별은 `isSummaryPrompt`(결론 프롬프트 시작 문구)로 한다. 섹션 제목으로 찾으면 직전 결론을 담은 후속 턴과 헷갈린다.
- SessionStore 쓰기 규칙: 캐시는 디스크 저장이 성공한 뒤에만 바꾼다(append·finish·reopen·setResumeId 모두). 예외는 `endInMemory` 하나다.
- 필수 이벤트 저장이 실패하면 세션을 중단하고 failed로 끝낸다(`storageFailed`). 판정은 반드시 `run.pipe` 체인 안에서 한다. 밖에서 읽으면 아직 저장이 진행 중일 수 있다.
- SessionStore `load`는 `meta.id !== id`면 거부한다(macOS 대소문자 무시 파일 시스템에서 같은 파일을 두 캐시가 덮어씀).
- 같은 턴 안에서 출력을 다시 시작할 때(resume 폴백 등)는 `text_delta{text:"", replace:true}`로 열린 발언을 먼저 비운다.
- Codex는 텍스트 델타가 없고, 한 턴에 agent_message가 여러 개 올 수 있다 → final = 마지막 agent_message.
- Codex `read-only` 샌드박스는 읽기를 막지 않는다. 참고 폴더 모드는 권한 프로필(`codexReadLimitArgs`: `default_permissions` + `permissions.comm_read.filesystem={HOME="none", 참고폴더="read"}`)로 홈 아래 읽기를 막는다(exec·resume 실측). `"/"`를 none으로 하면 `/bin/cat`조차 못 떠서(종료 134) 홈만 막는다 → 홈 밖(/etc, /tmp, /Volumes)은 여전히 읽힌다. 참고 폴더가 홈 자체·상위면 막을 수 없어 `http.ts`가 거부한다.
- Codex `view_image`는 셸 샌드박스 밖에서 파일을 읽는다(프로필 없이 밖 이미지 읽힘, 실측) → `CODEX_ISOLATION_ARGS`에 `--disable view_image --disable image_generation`. 프로필이 있으면 모델이 정책 문구를 보고 도구 호출 자체를 건너뛰어 "판정 불가"가 잦다 → 실측 프롬프트는 "추측하지 말고 반드시 실행"을 매 턴 넣는다.
- CLI 자식 프로세스 env는 `server/agents/env.ts` 허용 목록(공통 + 벤더 접두사)만 받는다(`spawnJsonl`·`execCommand`). 없으면 Codex 셸이 서버의 토큰·키를 `echo`로 읽었다(실측). 로그인이 깨지면 목록에 추가할 것. 프록시 변수도 모델 셸이 그대로 읽으므로 인증정보(`user:pw@`)가 든 값은 버린다 — 인증 프록시가 필요하면 env로 풀지 말고 CLI 쪽 설정으로.
- Codex 기본 도구 이름은 rollout `additional_tools`에 두 형태로 온다: 구조화된 `{type, name}`(namespace는 하위 `tools`)과, code mode일 때 `functions.exec` 설명 안의 `` ### `name` `` 표기(`exec_command`·`apply_patch` 등은 여기에만 있음). 한쪽만 읽으면 노출을 놓친다 → `codexExposedToolNames`(`scripts/probe/attempts.ts`).
- `--ignore-user-config`여도 `~/.codex/AGENTS.md`(전역 지침)와 스킬 목록은 프롬프트에 들어간다(rollout 확인). 보안 경계는 아니지만 답변 언어·스타일에 영향.
- Codex code mode(JS `tools.exec_command`)로 돈 명령은 `exec --json`에 `command_execution` 항목이 안 나온다 → UI "명령 실행" 상태도 안 뜬다. 호출 원문은 세션 기록 `~/.codex/sessions/**/rollout-*-<threadId>.jsonl`의 `custom_tool_call`에만 있다(권한 실측이 여기서 읽음).
- `codex sandbox`(0.169)는 `-P <권한 프로필>`이 필수이고 `sandbox_mode`·`sandbox_workspace_write.*` `-c`를 무시한다. 같은 정책은 `-P x -c 'permissions.x.extends=":workspace"' -c 'permissions.x.filesystem={":tmpdir"="none", ":slash_tmp"="none"}'`로 만든다. 기본 `:workspace`는 /tmp·$TMPDIR 쓰기 허용(실측).
- Codex MCP 격리(실측 0.169): 모든 `exec`/`exec resume`에 `CODEX_ISOLATION_ARGS`(`--ignore-user-config --disable apps`). `--ignore-user-config`만으론 계정 단위 ChatGPT 앱 커넥터(`codex_apps` 10개)가 남는다. 사용자가 신뢰한 폴더의 `.codex/config.toml` MCP는 샌드박스 밖에서 프로세스로 실행된다(이 플래그로 같이 차단). 별도 CODEX_HOME은 앱을 못 막고 `auth.json` 갱신이 갈라져 버렸다. 부작용: 사용자 config의 `model`·추론 강도도 무시된다. 2차 감시(`mcp_tool_call` → 턴 실패)는 code mode 호출을 못 본다. 노출 도구 확인은 rollout `additional_tools`·`world_state.tools` → `probe-perms codex`의 `isolation`(노출·검증 불가·차단 중 하나라도 있으면 구현자 불가). 두 레코드 모두 **바뀔 때만** 기록되고(같은 플래그 resume 턴엔 없음), `additional_tools`는 **추가분**(마지막 것만 보면 앞의 MCP를 놓침), `world_state`는 full 교체·델타 병합(`tools: {}` 변경 없음, `null` 비움, MCP 없으면 키 자체가 없음). 파일에 `additional_tools`가 없으면 검증 불가(0개로 통과시키지 않음). 어댑터 이벤트 소비자는 첫 error에서 멈춰야 runCli가 CLI를 정리한다.
- Claude 구현자(acceptEdits)는 복사본 안이어도 `.git/hooks`·`.claude/settings.json` 쓰기가 거부됐다(실측). Codex workspace-write도 `.git/hooks` 쓰기 거부.
- 참고 폴더: Claude는 `--add-dir <dir>`만으로 그 폴더가 읽히고 밖은 계속 거부된다(Read 허용 불필요, 실측). Codex는 cwd를 참고 폴더로 둔다(resume도 같은 cwd).
- 재접속 합성 델타는 소수 seq(`lastSeq + (i+1)/(n+1)`, 진행 중 슬롯마다 다름) + `replace: true`. 자동 재접속한 클라이언트는 이미 일부 델타를 갖고 있으므로 누적하면 텍스트가 중복된다. 클라이언트는 seq가 같거나 작으면 버리므로 슬롯끼리 seq가 겹치면 안 된다.
- 독립 1라운드(`independentFirst`)는 `turn_end`가 완료 순서로 저장된다. `restoreHistory` 결과를 그대로 쓰지 말고 `runSession`처럼 1라운드를 참가자 순서로 정렬하고 lastSpokeAt=0으로 둬야 한다. 그러지 않으면 2라운드 프롬프트에서 상대 1라운드 발언이 빠진다. 독립 라운드는 프롬프트 하나(`buildIndependentPrompt`)를 폴백에도 쓴다. 상대 발언을 넣는 경로를 새로 만들지 말 것. "1라운드 = 독립"이 아니다: 첫 구간이 발언 없이 멈추면 후속 구간이 1라운드부터 시작한다(그때는 순차, 질문 포함). 실행 여부는 `independentSegment`, 복원 정렬은 `independentFirst`(1라운드 시작 후속 구간이 있으면 끔)로 따로 본다.
- CLI는 `detached`로 띄우고 `process.kill(-pid)`로 그룹째 죽인다. 직계 자식만 죽이면 손자 프로세스가 stdout을 물고 있어 스트림이 안 끝난다.
- Vite 프록시 키는 `"/api/"`(슬래시 포함). `"/api"`면 `web/api.ts` 모듈 요청까지 서버로 가서 흰 화면이 된다.
- 후속 질문으로 한 세션에 `session_end`가 여러 번 기록된다. 클라이언트가 스트림 종료를 판단할 때는 "마지막으로 받은 이벤트가 session_end인지"로 봐야 한다. session_end를 한 번이라도 봤는지로 판단하면, 후속 진행 중 연결이 끊겼을 때 재접속하지 않는다.
- 실 CLI 서버(4317)가 떠 있을 때 UI 확인은 `COMM_FAKE=1 PORT=<다른 포트>`(데모 저장소 분리됨) 또는 임시 데이터 폴더 + FakeAgent 서버로 한다. scratchpad 스크립트는 `.mts`로 둬야 top-level await가 된다.
- UI 확인은 API curl로 끝내지 말고 헤드리스 Edge로 렌더링까지 본다: `"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --headless=new --dump-dom` / `--screenshot` (Chrome 없음).
- 합의 표시(`[합의: 예|아니오 - 쟁점]`)는 마지막 비어있지 않은 줄만 인정한다(본문 중간 인용은 무시). `turn_end.text`는 표시 포함 원문 그대로 저장·전달하고, 화면에서만 `stripAgreement`로 뗀다. 표시 누락 = 합의 아님.
- 결론 요청(`conclude`)은 구간의 첫 발언이 끝나기 전엔 반영되지 않는다(턴 시작 직전에만 확인). 게이트 어댑터 테스트는 대기 등록 전 `release()`가 유실되므로 조건이 될 때까지 반복 release한다.
- SSE 연결 실패 구분: 서버가 비200(없는 세션 404 등)으로 거부하면 `EventSource`는 재접속하지 않고 `readyState=CLOSED`로 `onerror`를 낸다. 네트워크 끊김은 `CONNECTING`(자동 재접속)이다. 전자만 실패로 표시한다.
- SessionManager 실행 자리 해제는 반드시 `release(run)`로 한다(준비 실패 포함). 준비 중에도 subscribe가 리스너를 붙이므로, `running = null`만 하면 그 SSE가 끊기지 않는다. `shutdown()` 이후엔 `closing`으로 새 실행을 거부한다.
- 서버는 Host·Origin이 로컬(127.0.0.1·localhost·[::1])인 요청만 받는다(DNS 리바인딩 방지, `server/http.ts` `onRequest`). 다른 기기·도메인에서 접속하는 기능을 만들면 이 검사를 같이 바꿔야 한다. `app.inject` 기본 Host는 `localhost:80`이라 테스트는 통과한다.
- 무제한 모드는 별도 필드가 없다: "합의 모드 + rounds 50(`UNLIMITED_ROUNDS`)"이 곧 무제한이다(`isUnlimited`). 숫자 모드(1~5)나 합의 상한(10)을 50과 겹치게 바꾸면 무제한으로 오인된다.
- 로그인 판정(실측): `claude auth status`는 JSON `loggedIn`(로그아웃이면 종료코드 1), `codex login status`는 로그아웃이면 "Not logged in" + 종료코드 1. 로그아웃 재현은 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`을 빈 폴더로 주면 된다(실제 로그인 안 건드림).
- 에이전트 목록은 `AgentRegistry`(기본 `agents.json` + 사용자 `data/agents.json`)가 가진다. 삭제는 없고 숨김만 있다(기존 세션 화면이 이름·색을 씀). 새 어댑터 종류는 `checkStatus()`를 구현하고 `defaultFactory`·`validateAgentInput`에 추가한다.
- 로컬 LLM(openai-compat) resumeId = `data/llm-threads/<id>.json` 대화 기록 파일 키. 지우면 후속 질문은 전체 기록 폴백으로 새로 시작한다. 데모는 `data/demo-agents.json`·`data/demo-llm-threads`.
- 전역 `dialog` CSS는 모바일 서랍용(높이 100dvh)이다. 다른 modal dialog는 클래스로 덮어쓰고 `height: fit-content`를 줘야 한다(UA modal은 `inset: 0`이라 auto면 늘어남). `.badge`는 세션 상태 배지 전용.
- 재시도(`retry_start`)는 실패·중단 세션만. 재개 위치는 `planRetry`가 마지막 구간의 `turn_end`만으로 계산한다(구간 안 `summary_start`·`rounds_end`·결론 재시도가 있으면 결론만). 새 종료·구간 이벤트를 만들면 `planRetry`와 `restoreHistory`가 같이 맞는지 확인할 것.
- 이어하기(resumeId)가 있는 발언은 실패 시 `speak()`가 전체 기록으로 1회 자동 재시도한다 → 가짜 실패로 실패 세션을 만들려면 연속 2회 실패시켜야 한다.
- 근거 링크 API(`server/evidence.ts`)는 실경로로만 접근을 판정한다: 파일이 있으면 realpath(파일), 없으면 가장 깊은 "있는"(lstat) 구성요소의 실경로가 참고 폴더 안이면 404, 아니면 403(끊어진 링크는 대상 위치와 상관없이 403). 링크를 건너뛰고 위로 올라가거나 경로 문자열로 판정하면 밖 파일 존재 여부가 403/404로 샌다. 검사 뒤 경로를 다시 읽으면 경쟁(상위 폴더·파일을 밖 링크로 교체)으로 밖 내용이 읽힌다(테스트로 재현) → realpath 결과를 macOS `O_NOFOLLOW_ANY`(`0x20000000`, Node 상수에 없음, 경로 중간 링크도 ELOOP)로 열고 그 핸들로만 stat·읽기 한다. 이 보장이 없는 OS(Linux는 openat2가 Node에 없음)는 `openFlagsFor`가 null → 501로 기능을 끈다. 재검증(realpath 다시 + dev/ino)만으로는 "밖으로 바꿔 열기 → 재검증 직전 원복 → 직후 다시 밖으로"를 못 막는다(테스트로 재현). `O_NOFOLLOW`와 `O_NOFOLLOW_ANY`를 같이 주면 EINVAL(실측). `O_NONBLOCK`이 없으면 작성자 없는 FIFO에서 open이 멈춰 libuv 스레드가 묶인다. 기준 폴더는 세션 시작 때 `SessionMeta.referencePin`(실경로·dev·ino, `http.ts` validate에서 서버가 구함)으로 고정한다. 실제 읽기는 `readPinned`가 자식 node 프로세스(cwd = pin 실경로)로 한다: cwd는 그 시점 폴더 inode를 가리키는 디렉터리 핸들이라(뒤에 경로를 바꿔도 안 따라감, 실측) 자식이 cwd dev·ino를 pin과 대조한 뒤 상대경로를 `O_NOFOLLOW_ANY`로 연다 = openat(dirfd) 대용. Node엔 openat이 없고 macOS `/dev/fd/N/rel`은 안 되며(실측), 같은 프로세스 `chdir`은 전역이라 못 쓴다. 경로 기반 재검사(열기 전후 checkPin)는 "폴더 교체 → 열기 → 마지막 검사 직전 원복"에 뚫렸다(테스트로 재현). 근거 테스트는 `describe.runIf(darwin)`이고 다른 OS는 501만 확인한다. 요청 때 `realpath(referenceDir)`만 믿으면 참고 폴더나 상위 링크를 바꿨을 때 옛 세션이 새 폴더를 읽는다. pin 없는 옛 세션은 409로 거부하고 화면도 링크를 안 만든다(`evidenceEnabled`가 세션 목록 메타의 pin을 봄) — 시작 때 폴더를 알 수 없어서다. 후속 질문의 CLI(`--add-dir`·Codex cwd)는 여전히 경로 문자열을 따르므로 이 고정과 무관하다. 회귀 테스트 `test/server/evidenceRace.test.ts`는 `realpath` 직후 바꿔치기를 mock으로 끼운다. "안" 판정은 `relative` 기반(접두사 비교 금지: `/ref`와 `/ref2`).
- 근거 링크 인라인 판정: react-markdown 블록 코드는 `language-` 클래스나 끝 개행을 가진다 → 둘 다 없을 때만 인라인. 슬래시 없는 경로는 확장자 허용 목록(`web/evidenceRef.ts`)으로 `e.topic` 같은 속성 접근 오탐을 막는다. 근거 패널 dialog는 UA modal `max-width`를 `none`으로 풀어야 모바일 전체 폭이 되고, 전역 `* { box-sizing: border-box }` 때문에 줄 번호는 `content-box`로 둔다.
- 로컬 LLM 대화 기록은 `threadsDir/<세션id>/<resumeId>.json`(`AgentRunInput.threadScope`)이다. 이어하기 폴백은 새 nanoid 파일을 만들고 resumeId를 덮어쓰므로, 최신 resumeId만 보고 지우면 옛 기록이 남는다 → 삭제는 세션 폴더째. 범위 도입 전 세션의 옛 위치(`threadsDir/<resumeId>.json`) 기록은 resume 때 읽기 전에 범위 폴더로 옮기고(`adoptLegacy`), 옮기지 못하면 fatal로 폴백을 막는다(복사만 하면 폴백이 resumeId를 바꾼 뒤 옛 파일이 고아가 됨). 옛 기록은 검증된(`isThread`) 대체본이 있을 때만 지운다(세션 폴더 쪽이 손상이면 옛 기록으로 복구, 둘 다 손상이면 둘 다 두고 fatal). 어댑터를 새로 부르는 경로는 threadScope를 넘길 것. 시작 시 정리(`reconcileResults` 등)를 새로 만들면 `deletePending` 세션은 건너뛸 것(지운 파일을 되살림).
- 세션 삭제는 파일을 지우기 전에 `meta.deletePending`을 저장한다(실패하면 아무것도 안 지움). 표시가 남은 세션은 continue·retry·archive가 `DeletePendingError`(409)이고 다시 삭제만 된다. 세션을 다시 돌리는 새 경로를 만들면 이 표시도 확인할 것.
- 세션 삭제 중에는 `SessionManager.deleting`이 continue·retry·archive(409)와 subscribe(null→404)를 막는다. 세션 id를 받는 새 실행·구독 경로를 만들면 `deleting`도 확인할 것. 사이드바 `SessionList`는 화면에 두 번(aside·모바일 서랍) 렌더링되므로 id 속성·dialog를 안에 두지 말 것(확인 창은 `App`에 하나).
- 도구 사용 기록: Codex 명령은 **실행 기록 파일(rollout)에서만**, 웹 검색은 `exec --json` `web_search`에서만 낸다(`command_execution`은 무시: 같은 호출이 기록 파일에도 있어 중복됨). resume 턴은 CLI 실행 **전** 파일 크기(`rolloutSize`)부터 읽어야 이전 턴 명령이 안 섞인다. `withRollout`은 final 직전에 한 번 더 읽는다(마지막 명령이 final 뒤로 밀리면 화면의 열린 발언이 이미 닫혀 버려짐). code mode 출력이 `Script running with cell ID N`이면 아직 안 끝난 것 → 이어지는 `wait{cell_id}` 호출 출력으로 원래 exec를 닫는다. Claude 도구 인자는 완성된 `assistant` 메시지에서만 읽는다(`content_block_start`의 input은 비어 있음). Codex 종료 코드는 명령 수와 개수가 같을 때만 짝짓고 아니면 결과 미확인(`ok` 없음)이다. `Script completed`를 성공으로 읽지 말 것: 출력만 넘긴 호출은 명령이 실패해도 completed다. `rolloutSize` 실패를 0으로 두면 resume에서 이전 턴 전체가 섞인다(undefined → 안내만).
- 진행 중 지시(`directive`)는 위치를 저장하지 않는다: `restoreHistory`가 앞선 `turn_end` 수로 position을 복원하고, 참가자는 `position >= lastSpokeAt`인 지시만 받는다(`interleave`). 대기열을 꺼내는 곳은 순차 턴 직전·결론 직전 두 곳뿐(`flushDirectives`)이고 독립 라운드 중엔 쌓아 둔다. 결론 쪽 flush와 `summary_start` emit 사이에 await를 넣지 말 것: SessionManager가 `summary_start`에서 동기로 접수를 닫으므로(409) 그 틈에 들어온 지시는 유실된다. 턴을 시작하는 새 경로를 만들면 flush도 같이. 결론(결과 있는 session_end) 앞 지시는 `concluded`로 복원돼 후속 구간에 다시 안 간다.
- 헤드리스 Edge `--window-size=390,…`는 실제 뷰포트가 492px라 스크린샷 오른쪽이 잘려 보인다(레이아웃 버그 아님). 모바일 확인은 500px 정도로 찍는다.
- 라운드마다 확인 = `confirmEachRound` + rounds 50. 무제한(합의 + 50)과는 `untilConsensus` 여부로 구분하고 둘은 동시 지정 불가(400). 멈춤은 실행을 살려 둔 await(`afterRound` → `waitAtRoundEnd`)라 멈춘 동안 실행 자리를 점유한다. 화면의 멈춤 판정은 마지막 `round_pause` 뒤에 해제 이벤트(`CLEARS_PAUSE`)가 없는지로 한다. `SessionManager.continue`는 후속 질문 이름이고, 멈춤 재개는 `nextRound`(`/next-round`)이고 화면이 본 멈춤 라운드(`round`)를 꼭 실어 보낸다(다르면 409: 끊겼던 탭의 예전 계속이 다음 멈춤을 푸는 것 방지).
- 남은 구독 한도(`server/agents/usage.ts`)는 상태 확인으로 못 얻는다(`auth status`·`login status`에 없음) → CLI 턴 출력에서만 갱신, 메모리 보관. Claude `rate_limit_event` `utilization`은 0~1 비율(Codex `used_percent`는 0~100). Codex 한도는 `exec --json`에 없고 rollout `token_count`에만 있다. 한도는 계정 단위라 CLI별 하나(같은 CLI 에이전트끼리 공유).
- Codex 하위 에이전트(`spawn_agent`)는 별도 rollout 파일에 남고(부모 기록의 spawn 메시지는 암호화, 하위 기록엔 부모 spawn 호출이 복사돼 들어옴) 부모의 `sandbox_policy`·cwd를 상속한다(실측 0.169, 새 턴). 부모-자식 연결 필드를 몰라 실측은 "시작 이후 바뀐 기록 + fixture id"로 찾는다(`codexRolloutsSince`).
- 실행 모드(`server/execution/`) 저장 위치는 항상 외부 루트다(`storage.ts`, 기본 `~/Library/Application Support/comm/execution`). comm `workspaces/`·`data/`에 실행 산출물을 두면 comm이 원본일 때 원본 해시가 바뀐다. 겹침 판정은 `within`(relative 기반, 자기 자신 포함)을 쓰고, 없는 경로는 `realish`(가장 가까운 기존 조상의 realpath)로 본다.
- `baselineHash`(원본 전체, 제외 파일 포함)와 `copyHash`(복사 대상만)는 대상이 달라 서로 비교하면 안 된다. 원본 변경은 baselineHash로, 사본·스냅샷 대조는 copyHash로 한다. comm이 원본이면 comm `data/`(토론 기록·agents.json)도 baselineHash에 들어가므로, 실행 중 토론 세션을 저장하면 승인이 무효가 된다.
- `VerifiedWorkspace`·`FrozenCandidate`는 모듈 안 WeakSet 등록으로 진위를 가린다(instanceof가 아님). 스프레드 복사나 JSON 복원 객체는 정책 검사를 통과하지 못한다. 서버 재시작 뒤 이어 쓰는 경로(PR2)는 `prepareWorkspace`/`freezeCandidate`를 다시 거쳐야 한다.
- `noWeb` Claude 인자는 `--allowedTools`를 아예 넣지 않는다(빈 허용 목록 인자 불가). 토론 인자(`WebSearch`·`WebFetch` 허용)는 그대로 유지한다.
