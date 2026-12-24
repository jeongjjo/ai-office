# AI 회의실 (ai-office)

Claude Code와 Codex가 주제를 놓고 토론해 결론을 정리한다. 그 결론이나 요구사항으로 **계획 → 승인 → 사본에서 구현·검토 → 격리 테스트 → 원본 적용**까지 이어 간다. 모든 과정은 웹 화면에서 실시간으로 본다. 폴더 이름은 `comm`이다.

![테스트 실행·원본 적용](screenshots/demo-checks.png)

먼저 해 보려면 **[데모](docs/demo.md)**: 실제 CLI 없이(사용량 0) 토론 → 실행 → 테스트 → 적용을 5분 안에 따라 할 수 있다.

## 전제

- macOS (테스트 실행 `sandbox-exec`·근거 링크 `O_NOFOLLOW_ANY`·사본 clonefile은 macOS에서만 검증했다. 다른 OS면 근거 링크는 501, 테스트 실행은 꺼진다)
- Node 24
- `claude`(Claude Code), `codex`(Codex CLI) 설치 후 각자 구독 계정으로 로그인. API 키는 필요 없다.
- 테스트 실행: Xcode 명령줄 도구 (자손 정리 C 도우미를 첫 사용 때 빌드)

## 실행

```bash
npm install
npm run dev              # 서버(4317) + Vite(5173) → http://localhost:5173
COMM_FAKE=1 npm run dev  # 데모 모드: 가짜 에이전트 (사용량 0, 기록은 data/demo-sessions)
COMM_FAKE=1 PORT=4318 npm run dev  # 실제 서버를 둔 채 데모
npm run build && npm start         # 빌드본을 서버 하나로 → http://127.0.0.1:4317
```

서버는 로컬(127.0.0.1·localhost)에서 온 요청만 받는다. 한 저장소에는 서버 하나만 뜬다(포트 잠금).

## 사용법

### 토론

- 참가자 2~4명(같은 AI 중복 가능), 역할(제안자·비판자·자유 토론자)을 정한다.
- 라운드: 1~5 / 합의할 때까지(최대 10) / 무제한 / 라운드마다 확인(라운드가 끝날 때 멈추고 계속·결론·지시 추가를 고름).
- "1라운드는 서로 안 보고 답하기": 1라운드는 동시에 독립 답변, 2라운드부터 서로의 답을 보고 순서대로.
- 진행 중 **지시**를 넣으면 다음 발언부터 반영된다. **지금 결론 내기**로 일찍 끝낼 수 있다.
- **참고 폴더**(절대경로)를 주면 그 폴더만 읽기 전용 근거로 쓴다. 발언 속 `경로:라인`을 누르면 그 파일 조각이 열린다(근거 링크).
- 끝난 세션에 **후속 질문**을 하면 같은 참가자가 각자의 CLI 세션을 이어(resume) 토론하고 결론을 다시 쓴다.
- 발언마다 읽은 파일·실행한 명령·웹 검색 목록이 붙는다. 상단 상태바에 에이전트 상태와 남은 구독 한도가 보인다.
- 세션은 보관(숨김)하거나 삭제할 수 있다. 에이전트는 ⚙에서 등록한다: Claude CLI·Codex CLI·로컬 LLM(OpenAI 호환).

### 실행 (구현)

1. 요구사항을 직접 쓰거나 **토론 결론에서** 시작하고, 프로젝트 폴더·구현자(Claude)·검토자(Claude 또는 Codex)를 고른다.
2. 구현자가 계획을 쓰고 **승인 대기**. 승인은 계획·원본 해시에 묶이고, 원본이 바뀌면 거부된다.
3. 원본을 외부 저장 루트(`~/Library/Application Support/comm/execution`)에 복사한 **사본**에서 구현하고, 검토자가 리뷰한다. 원본은 그대로다.
4. 변경 패널에서 파일별 diff·계획 밖 변경·리뷰를 본다. `changes.patch`는 `git apply`로 직접 적용할 수도 있다.

### 테스트 실행

- 후보의 루트 `package.json` `typecheck`·`test`만 실행한다. 실행 전에 스크립트 본문과 pre/post 훅을 그대로 보여 주고, 화면에 보인 값(`checkHash`)으로만 시작한다.
- AI가 아니라 **서버가** 일회용 사본에서 `sandbox-exec`로 돌린다. 외부망·localhost·사본 밖 쓰기·홈 읽기를 막고, 5분·출력 1MiB 제한, 분리된 자손 프로세스까지 정리한다.
- `node_modules`는 원본에서 복사하고 lockfile v3와 대조한다. 맞지 않으면 실행하지 않는다(자동 설치 없음).
- 새 `*.test.*`는 "테스트 추가", 기존 테스트·설정·lockfile·테스트 폴더 변경은 "기준 변경"(통과해도 면제 근거 아님)으로 표시한다.

### 원본 적용

- **적용 미리보기**가 쓰기 없이 충돌을 판정한다. 적용은 전부 아니면 거부이고, 적용 기록(journal)을 먼저 남긴다.
- 감지한 테스트가 모두 지금 후보·의존성으로 통과하고 기준 변경이 없을 때만 "테스트를 통과하지 않은 변경" 확인이 면제된다.
- **되돌리기**는 이번에 쓴 파일 중 아직 후보 내용인 것만 되돌린다. 커밋·푸시는 하지 않는다.

## 권한·격리 정책

**토론 참가자**
- 파일 쓰기 불가. 모든 참가자가 웹 검색을 쓸 수 있다.
- Claude: 작업 폴더 밖 읽기 거부, 참고 폴더는 `--add-dir`로만 연다. `--setting-sources project --strict-mcp-config`로 사용자 훅·플러그인·MCP를 불러오지 않는다.
- Codex: 참고 폴더가 없으면 셸을 끈다. 있으면 권한 프로필로 홈 아래 읽기를 막고 참고 폴더만 연다. 이미지 보기·생성, ChatGPT 앱 커넥터, 사용자 설정·MCP도 끈다.
- CLI 자식 프로세스 env는 허용 목록만 넘긴다(서버의 토큰·키가 모델 셸에 보이지 않게).

**실행 모드**
- 구현자는 사본 안에서만 쓴다. 검토자는 읽기 전용.
- 실행 역할의 사용자·전역 지침(CLAUDE.md)과 도구 목록을 줄인다.

**알려진 한계**
- Codex 권한 프로필은 홈 아래만 막는다. 홈 밖(`/etc`, `/tmp`, `/Volumes`)은 읽힌다.
- Codex 전역 지침(`~/.codex/AGENTS.md`)은 끌 수 없어 프롬프트에 들어간다(수용).
- 테스트 샌드박스 안에서 `launchctl print`(launchd 상태 읽기)는 된다(수용). localhost를 전부 막아서, 실제 TCP로 listen·접속하는 테스트는 실패로 보인다.

근거와 실측 결과는 `CLAUDE.md` Gotchas와 [실행 모드 설계](docs/implementation-mode.md)에 있다.

## 검증

```bash
npm run typecheck && npm test   # 실제 CLI 호출 없음
```

실제 CLI·OS 동작은 실측 스크립트로 다시 확인한다(결과는 `data/probe/`):

| 스크립트 | 재는 것 | 사용량 |
|---|---|---|
| `npx tsx scripts/smoke.ts "주제"` | 실제 CLI로 토론 한 번 | 있음 |
| `npx tsx scripts/probe-perms.ts [claude\|codex] [--sandbox-only]` | 구현자·검토자 권한(쓰기 범위, 노출 도구, MCP 격리) | `--sandbox-only`는 없음 |
| `npx tsx scripts/probe-discuss.ts [claude\|codex]` | 토론 모드 참고 폴더 읽기 범위·env 노출 | 있음 |
| `npx tsx scripts/probe-sandbox.ts [--deny-default]` | 테스트 격리(외부망·localhost·사본 밖 쓰기·홈 읽기)와 comm 자체 typecheck·test | 없음 |
| `npx tsx scripts/probe-escape.ts` | 샌드박스 탈출 경로(unix 소켓·launchctl·open·signal 등) | 없음 |
| `npx tsx scripts/probe-reap.ts [--deny-default]` | 분리된 자손 프로세스 식별·정리 | 없음 |

## 문서

- [데모](docs/demo.md) · [실행 모드 설계](docs/implementation-mode.md) · [개발 로드맵](docs/development-roadmap.md)
- 토론 결론: [docs/discussions/](docs/discussions/) · 변경 기록: [CHANGELOG.md](CHANGELOG.md) · 진행 상황: [docs/handoff.md](docs/handoff.md)

## 새 에이전트 종류 추가

1. `server/agents/<name>.ts`에 `AgentAdapter`를 구현한다. `run()`은 CLI 출력을 `AgentEvent`(status·text_delta·tool_*·final·error)로 바꾸고, `checkStatus()`는 로그인·설치 상태를 돌려준다.
2. `server/types.ts`의 `AdapterKind`, `server/agents/registry.ts`의 `defaultFactory`·`validateAgentInput`에 등록한다.
3. 기본 목록은 `agents.json`, 사용자 등록은 화면 ⚙(`data/agents.json`). 삭제는 없고 숨김만 있다(기존 세션 화면이 이름·색을 쓴다).
