# AI 회의실 (comm)

주제를 던지면 Claude Code와 Codex가 정해진 라운드만큼 번갈아 토론하고 결론 글을 정리한다.
그 과정은 웹 UI에서 실시간으로 볼 수 있다. 상단 상태바에서 누가 무엇을 하는지 보이고, 아래 채팅 로그에 발언이 쌓인다.

## 전제

- Node 24
- `claude`(Claude Code), `codex`(Codex CLI)가 설치되어 있고 각자 구독 계정으로 로그인된 상태. API 키는 필요 없다.

## 실행

```bash
npm install
npm run dev              # 서버(4317) + Vite(5173) → http://localhost:5173
COMM_FAKE=1 npm run dev  # 데모 모드: 실제 CLI 대신 가짜 발언 (사용량 0)
COMM_FAKE=1 PORT=4318 npm run dev  # 실제 서버를 띄워 둔 채 데모 (Vite 프록시도 같은 PORT를 따른다, 기록은 data/demo-sessions)
npm run build && npm start   # 빌드본을 서버 하나로 → http://127.0.0.1:4317
```

- 테스트: `npm test`, 타입체크: `npm run typecheck` (실제 CLI는 호출하지 않음)
- 실제 CLI 스모크(사용량 소모): `npx tsx scripts/smoke.ts "주제"`
- CLI 출력 fixture 재캡처(CLI 업데이트로 포맷이 바뀌었을 때): `npx tsx scripts/capture-fixtures.ts`

## 사용법

1. **+ 새 세션**에서 주제를 입력하고 참가자(2~4명, 같은 AI 중복 가능)와 역할(제안자/비판자/자유 토론자)을 정한다. 라운드는 1~5 사이.
2. 1라운드는 참가자 전원이 한 번씩 발언하는 것이다. 마지막 라운드가 끝나면 첫 번째 제안자(없으면 첫 참가자)가 결론을 정리한다.
3. **참고 폴더**(선택, 절대경로)를 지정하면 두 AI가 그 폴더의 파일을 읽기 전용으로 근거 삼아 토론한다. 예를 들어 이 저장소 경로를 넣고 "다음 단계 설계"를 토론할 수 있다.
4. 결론 카드에서 복사하거나 `.md` 파일로 다운로드할 수 있다. 진행 중에는 **중지**할 수 있다.
5. 끝난 세션 아래 **후속 질문**에 질문과 라운드 수를 넣으면 같은 참가자가 각자의 CLI 세션을 이어(resume) 토론을 계속하고, 원 주제와 모든 후속 질문을 반영한 최신 결론을 다시 쓴다. 여러 번 반복할 수 있다.

한 번에 하나의 세션만 진행된다. 기록은 `data/sessions/`에 저장되고, 에이전트 실행 폴더는 `workspaces/<id>/`다.

## 권한 정책 (토론 모드)

- 모든 참가자가 웹 검색을 쓸 수 있다.
- 파일 수정은 막혀 있다. Claude는 Bash를 쓸 수 없다.
- Codex는 참고 폴더가 없으면 셸 도구를 끈다(`--disable shell_tool --disable unified_exec`). 참고 폴더가 있으면 셸로 파일을 읽어야 해서 켜 둔다. 이때는 `read-only` 샌드박스가 쓰기만 막고, 읽기 명령(cat, rg 등)은 실행된다.
- Claude는 작업 폴더 밖 파일을 읽을 수 없다. `Read`를 허용 목록에 넣지 않아 기본 권한 규칙으로 거부된다.
- **한계:** Codex는 `read-only` 샌드박스에서도 작업 폴더 밖 파일을 읽을 수 있다. 현재는 시스템 프롬프트로만 금지하고 있으니, 민감한 파일이 있는 환경에서는 주의해야 한다.
- Claude는 `--setting-sources project --strict-mcp-config` 옵션으로 실행한다. 그래서 사용자의 훅, 플러그인, MCP 설정을 불러오지 않는다.

## 새 에이전트 추가 (예: Gemini)

1. `server/agents/<name>Cli.ts`에 `AgentAdapter`를 구현한다. CLI의 JSON 출력을 `AgentEvent`(status / text_delta / final / error)로 바꾸는 부분이다.
2. `server/types.ts`의 `AgentConfig.adapter` 유니온과 `server/agents/registry.ts`의 `createAdapter`, `ADAPTER_COMMANDS`에 등록한다.
3. `agents.json`에 항목을 추가한다. UI의 선택칸과 상태바에는 자동으로 나타난다.
