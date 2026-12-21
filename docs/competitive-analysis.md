# 경쟁·참고 프로젝트 분석

- 작성: 2026-12-21. Claude 조사 + Codex 독립 분석·교차 검토 1회 반영. 기준 저장소는 `gh api`로 확인하고, `git clone --depth 1`로 README와 핵심 소스를 읽었다(실행하지 않음).
- 스타 수·마지막 푸시는 2026-12-21 조회 값이다. "미확인"은 소스에서 확인하지 못한 항목이다.
- 다른 프로젝트의 코드는 복사하지 않는다. 설계만 참고한다.

## 한눈에 보기

| 프로젝트 | 언어·라이선스 | 스타 / 마지막 푸시 | 형태 | 에이전트 호출 | 토론 방식 | 구현까지 하는가 |
|---|---|---|---|---|---|---|
| comm (이 저장소) | TS · 미지정 | — | 로컬 웹 앱 | Claude·Codex CLI, OpenAI 호환 HTTP | 순차 라운드, 합의 표시, 결론 1명 작성 | 아직 아님(실행 모드 설계 중) |
| [yonk-labs/abe](https://github.com/yonk-labs/abe) | Rust · MIT | 2 / 2026-09-03 | CLI + MCP 서버 + 작은 웹 UI | CLI(codex·claude·opencode) + HTTP | 0라운드 병렬 독립 → 비판 라운드 → 의장 종합 또는 다수결 | 아니오 |
| [hamza-aziz-ai/codex-claude-council](https://github.com/hamza-aziz-ai/codex-claude-council) | JS · MIT | 10 / 2026-12-15 | MCP 서버·CLI 플러그인 | Claude·Codex CLI(선택: API) | 독립 답변 → 동시 교환 + `VERDICT: AGREE/DISAGREE` 반복 → 종합 → 상대가 확인 | 아니오 |
| [hex/claude-council](https://github.com/hex/claude-council) | Shell · MIT | 1001 / 2026-12-10 | Claude Code 플러그인 + Desktop 확장 | 여러 CLI·API "좌석" | 병렬 답변, 선택적 debate 2라운드 | 아니오 |
| [enpixeles-ai/megazord-cli](https://github.com/enpixeles-ai/megazord-cli) | JS · MIT(코드만, 캐릭터·로고·아트워크는 별도 권리) | 9 / 2026-11-19 | CLI | Claude·Codex·Kimi·Gemini 등 CLI | 토론 → 심판(Claude)이 JSON 작업 분배 계획 | 예(원본 저장소에서 바로) |
| [yogirk/agent-council](https://github.com/yogirk/agent-council) | TS · MIT | 98 / 2026-04-07 | 에이전트 스킬 + CLI | Claude·Codex·Gemini CLI | 1단계 병렬 독립 → 2단계 익명 상호 평가·순위 → 3단계 의장 종합(신뢰도) → 4단계 지적(nudge) | 아니오 |
| [karpathy/llm-council](https://github.com/karpathy/llm-council) | Python · **라이선스 명시 없음** | 27810 / 2025-11-22 | 로컬 웹 앱 | OpenRouter API | 독립 답변 → 익명 순위 → 의장 종합 | 아니오 |
| [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) | Rust+TS · Apache-2.0 | 29063 / 2026-12-05 | 데스크톱/웹 칸반 | 여러 코딩 에이전트 실행기 | 토론 없음 | 예(태스크별 worktree, diff 리뷰, PR) |
| [awslabs/cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator) | Python · Apache-2.0 | 1996 / 2026-12-20 | tmux 기반 오케스트레이터 | 여러 CLI(tmux 세션) | 토론 없음(감독자 → 작업자 위임) | 예(작업 위임) |
| [michaljerzylew/openfusion](https://github.com/michaljerzylew/openfusion) | Python · MIT | 8 / 2026-06-13 | Claude Code 스킬 | codex·agy·grok CLI + Claude | 주장(claim) 단위 3라운드 검증, 자기 투표 제외, 비투표 종합자 | 예(승인 1회 뒤 자율 실행) |

## 프로젝트별 분석

### yonk-labs/abe
- **comm보다 나은 점**: 0라운드를 `join_all`로 병렬 독립 실행한다(`src/debate.rs`). 비판 프롬프트에 "다수에 맞추려고, 혹은 달라지려고 입장을 바꾸지 말라"는 규칙이 있다. 익명화 옵션, 결정 프로토콜 선택(의장 종합 / 다수결), 토론 예산(`max_secs`)과 응답 없는 참가자 제외, 프롬프트에 넣는 파일 내용의 비밀값 사전 검사(`src/safety.rs`)도 있다. MCP 서버로 다른 에이전트가 토론을 호출할 수 있다.
- **comm이 나은 점**: 실시간 스트리밍 UI, CLI 세션 resume, 재시도·저장 일관성, 권한 실측. abe의 Codex 호출은 `exec -s read-only --ephemeral`뿐이라 사용자 MCP·플러그인 격리가 없다(`src/provider/cli.rs`). 참고 파일은 내용을 프롬프트에 붙이는 방식이라 에이전트가 코드를 직접 탐색하지 못한다.
- **참고할 설계**: 독립 0라운드, 입장 변경 규칙, 결정 프로토콜 분리, 예산·죽은 참가자 처리, 비밀값 검사.
- **도입하지 말 것**: 페르소나 묶음(경영진·마케터 등), Docker 배포. 개인 코딩 도구와 맞지 않는다.

### hamza-aziz-ai/codex-claude-council
- **comm보다 나은 점**: 토론 프로토콜이 가장 정교하다. 독립 답변 뒤 두 모델이 **동시에** 교환하고 매번 `VERDICT: AGREE|DISAGREE`를 낸다. 같은 교환에서 둘 다 동의해야 끝나고, 상한(기본 5)에 닿으면 합의점과 쟁점을 양쪽 입장으로 정리해 "합의 안 됨"으로 표시한다. 종합자가 쓴 최종 답을 다른 쪽이 확인하고, 다르면 1회 수정한다(CHANGELOG). 사용자 자신의 Claude·Codex 세션 이어받기, 호스트 세션이 직접 참가자가 되는 `council_join`, MCP 도구 제공, 벤치마크(`bench/`)도 있다.
- **comm이 나은 점**: 웹 UI와 진행 가시성, 참가자 2~4명·역할 선택, 로컬 LLM. codex-claude-council은 두 모델(Codex·Claude) 고정 구조다. Codex를 **사용자 config 그대로** 돌린다("`-c sandbox_mode=read-only`가 config를 이긴다"고 실측, CHANGELOG) → 사용자 MCP 서버가 로드된다. comm의 격리 방향(`CODEX_ISOLATION_ARGS`)이 보안상 더 엄격하다.
- **참고할 설계**: 동시 교환 + 같은 교환 내 상호 동의 종료 조건, 종합 후 상대 확인 1회, 상한 도달 시 "합의 안 됨" 정리 형식.
- **도입하지 말 것**: 원격 ssh 참가자, Cloudflare 터널 공개. 로컬 전용 원칙과 맞지 않는다.

### hex/claude-council
- **comm보다 나은 점**: 격리가 가장 철저하다.
  - Codex를 질문마다 별도 `CODEX_HOME`에서 돌린다. 이 홈의 `config.toml`은 사용자 model·effort만 옮기고 skills·plugins·apps·hooks·memories를 끄며, `auth.json`은 링크로 둔다. 키체인 로그인이면 격리할 수 없다고 답변에 표시한다(README "Seat isolation").
  - Codex에 `--disable shell_tool unified_exec view_image image_generation`과 `web_search="disabled"`를 준다. 이유는 read-only 샌드박스여도 셸로 절대경로 파일을 읽을 수 있어서다(CHANGELOG, codex-cli 0.174 실측).
  - CLI마다 환경변수를 기본값과 그 벤더 변수만 남기고 지운다(`TESTING.md`의 query-council 항목).
  - 빈 읽기 전용 스크래치 폴더에서 실행하고, git 저장소 안의 TMPDIR은 거부한다.
  - 선택 기능으로, Claude가 멈추기 전에 다른 모델이 diff를 리뷰하는 Stop-gate가 있다(README "Stop-gate review", 기본 꺼짐).
- **comm이 나은 점**: 참고 폴더를 근거로 한 코드 토론, 여러 라운드 토론, 웹 UI, 후속 질문. claude-council은 코드를 읽히지 않는 질문 응답용이다.
- **참고할 설계**: 환경변수 정리, Codex 이미지 도구 비활성, "격리 못 함"을 답변에 드러내는 방식, 가짜 CLI 기반 테스트(`fake-clis.bats`), 구현 결과에 다른 모델의 diff 리뷰를 붙이는 Stop-gate.
- **도입하지 말 것**: 셸 스크립트 중심 구조, 키 입력 패널.

### enpixeles-ai/megazord-cli
- **comm보다 나은 점**: 토론 → 계획(누가 무엇을 만드는지 JSON) → 승인(`megazord plan` / `approve`) → 병렬 빌드 흐름이 이미 있다. 단계마다 허용 목록의 검증 명령(test·lint·compile)을 돌린다.
- **도입하지 말 것(반면교사)**:
  - 빌드를 원본 저장소에서 바로 한다(`cwd: repo`, `bin/council-dev.js`). 되돌리기는 사용자의 git에 맡긴다.
  - Codex 샌드박스(bubblewrap)가 실패하면 `danger-full-access`로 재시도한다(`codexSandboxFailed` → 재실행).
  - Kimi·Gemini는 `--yolo`로 돈다.
  - comm 실행 모드의 "원본 보호·샌드박스 실패 시 중단" 원칙과 정반대다.
- **참고할 설계**: 계획 승인 단계 분리, 검증 명령 허용 목록, 범위를 줄이는 "Pruner"(필수가 아닌 항목은 이유가 없으면 계획에서 뺌).

### yogirk/agent-council
- **comm보다 나은 점**: 익명 상호 평가(정확성·완전성·실현 가능성 점수와 순위), 의장 종합의 참가자별 신뢰도, 결론 뒤 특정 참가자 지적(nudge). 정족수가 모이면 느린 참가자에게 유예 시간을 준다.
- **comm이 나은 점**: 웹 UI, 다라운드 토론, 권한 실측.
- **참고할 설계**: 대결 모드 교차 리뷰의 익명화, 정족수 + 유예 시간. nudge는 comm의 후속 질문과 거의 같다.

### karpathy/llm-council (참고)
- 독립 답변 → 익명 순위 → 의장 종합의 원형. 토론 라운드는 없다.
- 공개 저장소에 라이선스 명시가 없다(`gh api` license null, LICENSE 파일 없음) → 코드 재사용은 보류하고 아이디어만 참고한다.

### BloopAI/vibe-kanban (참고)
- 태스크마다 git worktree를 만들고, 경로별 잠금·잔여물 정리·`git worktree prune`을 거친다(`crates/worktree-manager/src/worktree_manager.rs`). diff 인라인 코멘트를 에이전트에 다시 보내고, 브라우저 미리보기와 PR 생성까지 한다.
- 실행기 설정에 `--yolo`·`--dangerously-skip-permissions` 옵션이 있다(`crates/executors`). 권한은 사용자 선택에 맡긴다.
- 여러 에이전트 결과를 비교·선택하는 기능은 README에 없다. 전체 코드·확장 기능에 있는지는 **미확인**이다.
- **참고할 설계**: worktree 생성 잠금·정리 절차, diff 인라인 코멘트 → 에이전트 재작업 루프.
- **도입하지 말 것**: SQLite + relay + Tauri 등 규모(크레이트 30여 개). 개인 도구에 과하다.

### awslabs/cli-agent-orchestrator (참고)
- tmux 세션으로 CLI 에이전트를 띄우고, 감독자가 작업자에게 위임(assign)·인계(handoff)·메시지를 보낸다. 스케줄 실행(flows)도 있다.
- **참고할 설계**: 에이전트 프로세스 상태 관리. 단 comm은 headless JSONL이라 tmux 방식은 필요 없다.

### michaljerzylew/openfusion (참고)
- 주장(claim) 단위 검증이 핵심이다. 1라운드는 독립·블라인드로 원자적 주장을 내고, 2~3라운드는 도구로 특정 주장을 VERIFY/REFUTE한다. 새 근거 없이는 입장을 못 바꾸고(다수라서 바꾸는 것 금지), 자기 투표는 제외한다. 검증된 주장으로만 PLAN.md를 만든 뒤 승인 1회 후 자율 실행한다.
- **참고할 설계**: "새 근거로만 입장 변경" 규칙, 자기 평가 제외, 무엇을 검증하지 못했는지 명시하는 계약 문구.
- 승인 대상은 PLAN.md와 `EXECUTION_ENVELOPE`(허용 범위)이고, 범위를 벗어나면 다시 묻고, 비가역 작업 전에는 복구 지점을 둔다(README). comm 실행 모드의 "예상 범위 밖 변경 = 재승인"에 그대로 참고할 만하다.
- **도입하지 말 것**: 승인 1회 후 완전 자율 실행, 모든 문장의 원자 주장화(호출 수 증가). comm은 원본 적용 직전에 사용자 승인을 한 번 더 받는다.

## comm의 위치

**이미 흔한 것** (차별점이 아님)
- 여러 CLI 구독으로 토론하기. 5개 프로젝트가 한다.
- 병렬 독립 1라운드와 의장 종합. abe·agent-council·llm-council·codex-claude-council이 하고, comm은 오히려 **없다**(순차 발언).
- AGREE/DISAGREE 합의 판정. codex-claude-council이 더 엄격하다.

**comm이 앞선 것**
- 실시간 웹 UI(상태바 + 스트리밍 발언). abe·llm-council도 웹 UI가 있지만 진행 중 스트리밍은 llm-council README에서 확인하지 못했고, abe는 미확인이다.
- 실제 CLI로 권한을 재는 회귀 스크립트(`scripts/probe-perms.ts`)와 구현자 권한 판정.
- 저장 일관성·재시도·재접속(SSE 리플레이) 같은 운영 품질.

**비어 있는 자리** (차별화 후보)
- **격리된 사본에서 같은 요구사항을 독립 구현 → 같은 테스트 → 교차 리뷰(익명 선택) → 비교 → 사용자 선택 → 선택본만 반영**을 웹 UI로 보여 주는 도구.
- vibe-kanban은 격리·diff는 강하지만 후보 비교·교차 리뷰는 README에서 확인하지 못했다(전체 코드 미확인). megazord는 구현까지 하지만 원본 저장소에서 바로 빌드한다.

**comm이 뒤처진 것** (따라잡아야 할 것)
- Codex 참고 폴더 모드의 읽기 범위. 셸이 켜져 있고 read-only 샌드박스는 읽기를 제한하지 않아, CLI 프로세스(사용자 계정)가 읽을 수 있는 참고 폴더 밖 파일을 읽을 수 있다(CLAUDE.md Gotcha). claude-council은 같은 이유로 셸을 끈다. 읽기를 막을 수 있는지(권한 프로필 등)는 미확인이다.
- CLI 환경변수 정리. `server/agents/jsonl.ts`와 상태 확인용 `server/agents/status.ts`의 `spawn`이 서버 환경을 통째로 상속한다. 모델이 실제로 그 값을 읽을 수 있는지는 CLI별 실측이 필요하다.
- Codex `view_image`·`image_generation` 비활성.

## 재사용 판단

| 출처 | 라이선스 | 판단 |
|---|---|---|
| abe, codex-claude-council, claude-council, megazord-cli, agent-council, openfusion | MIT | 코드를 옮기려면 저작권 고지가 필요하다. comm은 TS라 옮길 코드가 적고(Rust·Shell·Python), 설계만 참고한다 |
| vibe-kanban, cli-agent-orchestrator | Apache-2.0 | 고지·변경 표시 의무. 설계만 참고한다 |
| llm-council | 명시 없음 | 코드 재사용 보류(별도 허락 없이는 쓰지 않음) |
