# CHANGELOG

## 2026-12-17

### 기능 추가

- **AI 회의실 MVP: Claude Code·Codex 라운드 토론 + 실시간 웹 UI**
  AI끼리 토론하는 과정을 눈으로 보기 위해 만들었다. 각 CLI를 headless(`claude -p --output-format stream-json`, `codex exec --json`)로 실행하고, 어댑터(`server/agents/*Cli.ts`)가 출력을 공통 `AgentEvent`로 바꾼다. 오케스트레이터(`runSession`)는 참가 슬롯 단위로 라운드를 돌리면서 resume으로 세션을 이어간다. resume에 실패하면 전체 기록으로 한 번 재시도한다. 진행 이벤트는 SSE로 하이브리드 UI(상태바 + 채팅 로그 + 결론 카드)에 보낸다. 재접속하면 저장된 이벤트와 진행 중인 텍스트를 다시 보내 화면을 복원한다.
- **에이전트 확장 구조**
  참가자를 `agents.json`과 어댑터로 등록하고, 같은 AI의 중복 참가와 2~4명 참가를 지원한다. Gemini 같은 다른 CLI 에이전트를 붙이려면 어댑터 파일 하나만 추가하면 된다.

### 보안

- **토론 모드 권한 제한 (실측 기반)**
  Claude는 `Read`를 허용 목록에 넣으면 작업 폴더 밖 파일(`~/.zshrc`)까지 읽혀서, `WebSearch`/`WebFetch`만 허용하도록 했다. 이렇게 하면 폴더 밖 읽기는 기본 권한 규칙으로 거부된다. Codex는 `read-only` 샌드박스에서도 폴더 밖 파일을 읽을 수 있어서 프롬프트 금지와 README 명시로 대응했다.

### 성능/용량

- **Claude headless 실행 시 사용자 설정 격리**
  기본 실행에서는 사용자 훅(tmux 상태 등)과 플러그인, MCP가 매 턴 로딩되어 첫 턴 캐시 생성 토큰이 약 32K였다. `--setting-sources project --strict-mcp-config`를 붙여 약 7K로 줄였다(비용 약 1/4). `--bare`는 OAuth를 지원하지 않아 쓸 수 없다.

### 버그 수정

- **진행 중 자동 재접속 시 발언 텍스트가 두 번 붙던 문제**
  SSE가 끊겼다가 브라우저가 자동으로 재접속하면, 서버가 보내는 복원용 합성 델타가 기존 텍스트 뒤에 붙어 "abcabc"처럼 보였다. 합성 델타에 `replace: true`를 달고, `reduceView`가 이를 누적하지 않고 교체하도록 고쳤다.
- **턴 종료·타임아웃 후 CLI 프로세스가 남던 문제**
  final/error를 받고 턴이 끝나도 자식 프로세스를 죽이지 않았다. 또 abort는 직계 자식에게만 신호를 보내서, stdout을 물고 있는 손자 프로세스가 있으면 스트림이 끝나지 않았다. `spawnJsonl`을 `detached`(새 프로세스 그룹)로 띄워 그룹 단위로 종료하고, 소비자가 중간에 멈추면 정리하도록 했다.
- **서버 종료 시 세션이 "중지됨"으로 기록되던 문제**
  `shutdown()`이 사용자 중지와 같은 경로를 타서 `stopped`로 저장됐다. 스펙대로 `interrupted`(중단됨)로 기록하도록 구분했다.

- **개발 서버(`npm run dev`)에서 흰 화면만 나오던 문제**
  Vite 프록시 키를 `"/api"`로 둬서 프리픽스가 겹치는 웹 모듈 `/api.ts` 요청까지 Fastify로 넘어갔다. 빌드본이 있으면 SPA 폴백이 `index.html`(text/html)을 돌려줘 모듈 로드가 실패하고 React가 마운트되지 않았다. 프록시 키를 `"/api/"`로 바꿨다. 테스트와 데모 확인은 API 레벨로만 해서 브라우저 경로를 안 탔기 때문에 놓쳤다.

- **서버 비정상 종료 후 세션이 계속 "진행 중"으로 보이던 문제 (Codex 리뷰)**
  재시작할 때 `markInterrupted()`가 메타 상태만 바꾸고 이벤트 로그에는 `session_end`를 남기지 않았다. 그래서 상세 화면은 계속 진행 중으로 보였고 SSE가 재접속을 반복했다. 이제 종료 이벤트도 함께 기록한다.
- **서버 종료 시 session_end가 stopped·interrupted로 두 번 기록되던 문제 (Codex 리뷰)**
  `runSession`이 낸 `stopped` 뒤에 매니저가 `interrupted`를 한 번 더 냈다. 이제 저장 전에 상태를 변환해 종료 이벤트를 하나만 남긴다.
- **토론 중 다른 화면으로 가면 끝나도 새 세션 버튼이 잠겨 있던 문제 (Codex 리뷰)**
  진행 중 세션을 보고 있을 때만 SSE로 종료를 알 수 있었다. 진행 중인 세션이 있는 동안에는 목록을 3초마다 다시 받아오도록 했다.

### 관련 커밋
- `[chore] 프로젝트 골격 및 공용 타입 추가`
- `[feat] JSONL 프로세스 러너 및 CLI 출력 fixture 추가`
- `[feat] Claude CLI 어댑터 추가`
- `[feat] Codex CLI 어댑터 추가`
- `[feat] 에이전트 레지스트리, 참가 슬롯, 프롬프트 빌더 추가`
- `[feat] 라운드 토론 오케스트레이터 추가`
- `[feat] 세션 파일 저장소 추가`
- `[feat] 세션 매니저 및 HTTP/SSE API 추가`
- `[feat] 웹 세션 상태 reducer 및 SSE 훅 추가`
- `[feat] 하이브리드 레이아웃 웹 UI 추가`
- `[docs] README 및 CHANGELOG 작성`
- `[fix] 재접속 텍스트 중복, CLI 프로세스 잔류, 종료 상태 기록 수정`
- `[fix] Vite 프록시가 api.ts 모듈까지 가로채 흰 화면 나오던 문제 수정`
- `[fix] 중단 세션 종료 이벤트 기록 및 진행 상태 갱신 수정`
