# CHANGELOG

## 2026-12-28

### 기능 추가

- **테스트 실패 출력의 격리 정책 힌트(`policyHint`)**
  실패한 테스트가 코드 문제인지 격리 정책 차단인지 구분할 단서가 없었다. `failed`이고 출력 끝에 `EPERM`·`Operation not permitted`가 있으면 `checks_end.policyHint`를 붙인다(`policyHintOf`). P3 PR3 수정 1회에서 쓸 `readLogTail`도 export했다. 문구 기반 참고 표시라 오류를 삼키는 테스트는 잡지 못한다.

- **P3 PR3: 테스트 실패 수정 1회 (후보 b)**
  후보 `a`의 테스트가 실패하면 사용자가 직접 고치거나 다시 계획해야 했다. 이제 0이 아닌 코드로 끝난 실패(`fixTargets`)에 한해 "실패 고치기 (1회)"를 누르면, `a` 사본을 복사해 검증한 `b`(`prepareFixWorkspace`)에서 구현자가 실패 로그 끝 32KB를 받아 고치고 검토자가 다시 본다(`runFix`, `POST /api/sessions/:id/fix`). `b`의 리뷰·테스트·적용 승인은 `b`의 `changesHash`에만 묶인다. 후보 이름은 인자로 받는다(`defaultCandidate`, API `candidate`, 화면 a/b 탭). 세션 status는 done 그대로이고(사용자 결정) `fix_start`/`fix_end` 이벤트로 남긴다. 그래서 `b`가 실패·중지되거나 저장이 실패해도 `a`를 그대로 적용할 수 있다. 저장 실패 경로가 failed로 닫으면 `applyContext`가 `a`까지 막아서 `run.fix`면 done으로 닫게 했다. 재시작 때 열린 수정은 `recoverFixes`가 interrupted로 닫고, 2회째는 `fix_start` 존재로 거부한다. `policyHint` 실패도 화면 경고와 구현자 지침("격리를 우회하지 마라")을 붙여 허용한다(사용자 결정).
  - 실측(2026-12-28, 실제 Claude 구현자·검토자, `scripts/demo-project` 사본에 `mul`이 `a + b`인 버그와 실패 테스트를 넣은 임시 프로젝트, 별도 경로·포트 4329·임시 저장 루트): 계획 → 승인 → 구현 `a`(sub 추가) → 리뷰 → `test` 실패(exit 1, policyHint 없음, `fix.eligible`) → 수정 → `b` 고정·재검토 → `b` `test`까지 API로 끝까지 돌았다. `b`의 미리보기는 `latest: {}`·`untested`로 `a` 결과가 넘어가지 않았고, 2회째는 "수정은 한 번만"으로 막혔다. 원본 파일 해시는 전후 같았다. 단 요구사항에 "sub 외 기존 코드는 바꾸지 마"를 넣었더니 구현자가 수정 요청보다 그 범위를 우선해 아무것도 고치지 않고 보고만 했다(`b` = `a`, 같은 `changesHash`, `b` 테스트도 실패). `b` 통과 경로는 FakeAgent 테스트로만 확인됐다.
  - 최종 리뷰 반영: 실측처럼 `b` = `a`(같은 `changesHash`)면 기본 후보를 `a`로 두고(`defaultCandidate` 서버·화면 같은 규칙) 화면에 "수정 1회가 변경 없이 끝났습니다" 경고를 띄운다. 적용 기록에 후보(`apply.candidate`)를 실어 다른 탭에서는 "후보 X를 적용함"으로 보인다. 구현자 지침의 "테스트를 바꿔서 통과시키지 마라"는 격리 실패에만 걸리게 좁혔다(자기 잘못된 테스트도 못 고치게 읽혔음). 출력 끝에 ``` 가 있어도 블록이 안 깨지게 fence 길이를 늘린다.

### 버그 수정

- **수정 1회 Codex 적대적 리뷰 3건: 재시작 복구 빈틈·옛 탭 되돌리기·확인 뒤 바뀐 수정 대상**
  ① `fix_end`와 `session_end`는 따로 저장돼 그 사이에 서버가 죽으면 `recoverFixes`가 `fix_end`만 보고 건너뛰어 화면이 진행 중에 갇혔다 → 마지막 이벤트가 `session_end`가 아니면 종료만 더한다. ② 되돌리기가 세션 id만 받아, 옛 탭의 되돌리기가 다른 탭에서 새로 적용한 다른 후보를 지울 수 있었다 → `ChangesView.apply.startedAt`을 요청에 실어 지금 journal과 다르면 409. ③ 수정 요청이 `changesHash`만 대조해, 확인 뒤 다른 탭에서 재실행한 실패 로그(보지 않은 정책 차단 포함)가 구현자에게 가고 1회 기회를 쓸 수 있었다 → 미리보기 `fix.runIds`를 실어 지금 대상과 다르면 409(`fix_start` 기록 전). HTTP는 두 값을 필수로 받고(400), 회귀 테스트 3건 + HTTP 검증을 더했다.

- **수정 1회 Codex 적대적 리뷰 2차: 변경 없는 b로 실패 확인 우회·복사 중단 뒤 폐기 실패로 a 손실**
  ① 테스트 결과를 후보 이름으로 갈라 봐서, 수정이 아무것도 안 바꾼 b(a와 같은 changesHash)를 골라 적용하면 a의 실패가 안 보여 `confirmFailedChecks` 없이 원본에 쓸 수 있었다 → `latestEnds`가 changesHash로만 결과를 찾아 같은 내용이면 결과를 공유한다(다른 후보는 해시가 달라 안 섞임, 수정 대상 `fixTargets`는 a 실행만). ② 사본 소유 표시를 복사가 끝난 뒤 써서, 복사 중 서버가 죽으면 표시 없는 b가 남고 폐기·삭제가 a를 먼저 지운 뒤 b에서 실패해 정상 후보 a를 잃었다 → 표시를 복사 전에 쓰고(a·b 둘 다), 폐기·삭제는 `removeWorkspaces`가 모든 후보 소유를 먼저 확인한 뒤 지운다. 회귀 테스트 3건.

- **실행 세션 화면: 채팅 로그 아래 빈 공간으로 변경 패널이 밀리던 문제**
  `.chat-log`가 `flex: 1`이라 `main`의 남는 높이를 전부 차지했다. 토론 화면은 아래가 결과 카드뿐이라 티가 안 났지만, 실행 화면은 로그가 짧고 창이 높으면 로그 아래가 빈칸이 되고 변경 패널(`ChangesPanel`)이 맨 아래로 밀렸다. 실행 세션에서만 `chat-log-exec`(`flex: 0 1 auto`)로 내용 높이만 쓰게 했다. 넘칠 때 140px까지 줄어드는 동작은 그대로다. 데모 서버 + 헤드리스 Edge(1280·500px, 높은 창 포함)로 전후 확인.

### 보안

- **토론 참가자 Claude에 comm·사용자 전역 지침이 섞이던 문제**
  참고 폴더 없는 일반 주제 토론(`uFsXm-kUKL`)에서 Claude가 comm `CLAUDE.md`의 Gotcha를 인용했다. `InstructionsLoaded` 훅으로 실측하니 토론 작업 폴더(`workspaces/<id>`)가 저장소·홈 아래라 comm `CLAUDE.md`와 `~/.claude/CLAUDE.md`가 상위 폴더 지침(Project)으로 로드됐다(`--setting-sources project`로 사용자 설정을 꺼도 홈이 상위라 잡힘). 저장소 밖 대조군은 0개. 실행 모드는 이미 막혀 있었고 토론 모드만 비어 있었다. `discussArgs`에 `--settings {autoMemoryEnabled: false, claudeMdExcludes: instructionExcludes(cwd, "reviewer")}`를 넣었다. 재실측: 저장소 안 작업 폴더·참고 폴더(홈 밖/comm 자신)·참고 폴더 하위 파일 읽기 모두 로드 0개(훅 실행 확인). 참고 폴더(`--add-dir`) 지침은 수정 전에도 자동 로드되지 않아 제외하지 않았다. 답변 언어는 프롬프트(한국어)로 고정돼 있고, 반말 말투는 전역 지침에서 오던 것이라 바뀔 수 있다. 작업 폴더를 저장소 밖으로 옮기는 안은 기본 실행 루트도 홈 아래라 전역 지침을 못 막아 버렸다.
- **근거 링크 읽기 프로세스의 Node 옵션 주입**
  `readPinned`가 `node -e READER <상대경로> …`로 자식을 띄웠는데, `-e` 뒤 인자도 Node 옵션으로 해석된다(실측: `node -e … --require=./x.js`가 x.js 실행). 참고 폴더에 `--require=.` 폴더와 `x.js`를 두고 그 경로의 근거를 요청하면, 자식 cwd가 참고 폴더라 `x.js`가 서버 사용자 권한으로 샌드박스 없이 실행됐다. 참고 폴더는 남의 저장소일 수 있고 링크는 AI 출력에서 만들어진다. ai-office 토론 `Yu7BWU7Ciu`(사실 확인 테스트)가 제기했고 직접 재현했다. 상대경로 앞에 `--`를 넣었고, 회귀 테스트는 해당 경로가 내용으로 읽히고 표식 파일이 안 생기는지 본다(`test/server/evidence.test.ts`).
- **CLI 자식 env: 벤더·로캘 변수를 정확한 이름으로만**
  `cliEnv`가 벤더 변수를 접두사(`ANTHROPIC_`·`CLAUDE_`·`OPENAI_`·`CODEX_`)와 `LC_`로 받아, `OPENAI_ADMIN_KEY` 같은 새 비밀값과 서버를 띄운 Claude Code 세션의 `CLAUDE_CODE_MESSAGING_TOKEN`·`CLAUDECODE` 등이 자식 CLI로 넘어갔다(ai-office 토론 `fOqBrfRl42`가 찾음, 실제 env 이름으로 확인). 이제 `VENDOR_VARS`(Claude: `ANTHROPIC_API_KEY`·`ANTHROPIC_AUTH_TOKEN`·`ANTHROPIC_BASE_URL`·`CLAUDE_CODE_OAUTH_TOKEN`·`CLAUDE_CONFIG_DIR`, Codex: `OPENAI_API_KEY`·`OPENAI_BASE_URL`·`CODEX_API_KEY`·`CODEX_HOME`)와 표준 로캘 7개만 넘긴다. `spawnJsonl`의 `opts.env`(필터를 건너뛰는 옵션, 쓰는 곳 없음)도 지웠다. API 키 전달 제거는 보류(토론 이견). Codex 리뷰: 처음 목록에서 `ANTHROPIC_AUTH_TOKEN`(BASE_URL과 짝인 Bearer 인증)·`CODEX_API_KEY`(`codex exec` 비대화형 인증)가 빠져 그 방식 사용자의 로그인이 깨질 뻔했다 → 추가.

### 버그 수정

- **SessionStore 캐시·디스크 불일치 2건**
  ai-office 토론 `2gzWLCNsnS`가 찾음. ① `create`가 캐시를 먼저 채우고 저장해, 저장이 실패하면 디스크에 없는 세션이 캐시에 남고 다음 `append`가 그 세션을 디스크에 만들었다 → 저장 성공 뒤 캐시에 넣는다. ② `load`가 파일을 읽은 뒤 캐시를 다시 보지 않고 덮어써, 캐시가 빈 세션에 동시 `append`·`get`이 오면 한쪽 이벤트가 빠진 객체가 캐시에 남고 다음 저장 때 디스크에서도 사라졌다(저장 실패 없이도) → 읽는 사이 캐시가 채워졌으면 그것을 쓴다. 서버 시작 때 `markInterrupted`가 전 세션을 캐시에 올려 실제로 걸릴 일은 드물었다. ②를 빼고 ①만 고치면 새 세션에도 경쟁이 생겨 둘을 함께 고쳤다.

### 문서

- **포트폴리오(이력서 토이 프로젝트) 문서 `docs/portfolio.md`**
  이력서에 넣을 항목과 면접 때 답할 근거가 CHANGELOG·Gotchas에 흩어져 있어 바로 꺼내 쓸 수 없었다. 백엔드 직무 기준 사례 3개(Claude headless 비용 32K→7K, CLI env 유출 허용 목록, 근거 링크 TOCTOU)를 이력서 줄과 사례별 증상·실측·원인·조치·한계·예상 질문으로 정리했다. 저장소가 private이라 이력서 줄은 파일명 없이 읽히게 쓰고, 사실은 기록에 있는 것만 옮겼다. 설계 `docs/superpowers/specs/2026-12-28-portfolio-design.md`.

### 관련 커밋
- `[fix] 토론 참가자 Claude 상위·전역 지침 제외`
- `[fix] 근거 링크 읽기 프로세스 Node 옵션 주입 차단`
- `[fix] SessionStore 캐시 불일치·CLI env 접두사 허용 수정`
- `[fix] CLI env 허용 목록에 인증 토큰 변수 추가 (Codex 리뷰 2건)`
- `[docs] 포트폴리오(이력서 토이 프로젝트) 문서 추가`
- `[docs] P3 PR3 수정 1회 계획`
- `[feat] 테스트 실패 출력의 격리 정책 힌트(policyHint)`
- `[refactor] 실행 후보 이름을 인자로 (수정 1회 준비)`
- `[feat] 수정 후보 사본 관문 prepareFixWorkspace`
- `[feat] 수정 1회 흐름 runFix (후보 b 구현·재검토)`
- `[feat] 수정 1회 API·재시작 정리`
- `[fix] 수정 실행 저장 실패 시에도 done으로 닫기`
- `[feat] 수정 1회 화면: 후보 탭·고치기 버튼·정책 힌트`
- `[docs] P3 PR3 수정 1회 설계·인수인계 갱신`
- `[fix] 수정 1회 최종 리뷰 반영: 변경 없는 수정 표시·적용 후보·지침 범위`
- `[docs] 수정 1회 문서 단서 보강`
- `[fix] 수정 1회 Codex 리뷰 3건: 재시작 복구·되돌리기·수정 대상 확인`
- `[fix] 수정 1회 Codex 리뷰 2차: 같은 변경 테스트 결과 공유·사본 소유 표시 순서`

## 2026-12-24

### 기능 추가

- **README 재작성·데모 시나리오(`docs/demo.md`)·예제 프로젝트**
  README는 토론 모드만 설명하고 있었다. 권한 한계도 옛 내용이었다(Codex가 폴더 밖을 읽는다 등, 지금은 권한 프로필로 홈 아래 차단). 실행·테스트·적용은 빠져 있었다. 그래서 사용법(토론·실행·테스트 실행·원본 적용), 권한·격리 정책과 알려진 한계, 실측 스크립트 표, 문서 지도로 다시 썼다. 데모는 `docs/demo.md`로 뺐다. 예제 프로젝트 `scripts/demo-project/`(의존성 없는 npm 계산 모듈 + 테스트)를 두고, `demoAdapter`는 이 프로젝트를 알아보면 `sub` 추가 + 새 테스트를 만들게 했다. 그래서 데모에서도 테스트 추가 표시·실제 샌드박스 테스트·면제 적용까지 이어진다. 다른 폴더에서는 기존처럼 `comm-demo.txt`를 만든다. 시나리오 회귀 `test/execution/demoProject.test.ts`, 스크린샷 `screenshots/demo-*.png`(데모 서버 + 헤드리스 Edge).

- **P3 PR2b: 격리 테스트 실행 승인·상태·재시작 정리·API·화면**
  PR2a 실행기는 함수뿐이라 화면에서 테스트를 돌릴 수 없었고, 적용은 항상 "테스트 안 함" 확인을 받았다. 이제 변경 패널의 테스트 영역에서 실제 스크립트 본문과 pre/post 훅을 보고 `typecheck`·`test`를 돌린다(`ChecksSection`, `GET checks/preview`·`POST checks`(202)·`GET checks/:runId/log`). 승인은 `checkHash`(변경·후보 전체·의존성 해시·격리 정책 버전·스크립트)에 묶이고, 시작 때 다시 계산해 다르면 409다(`server/execution/check/status.ts`). 시작 기록 `checks_start`는 done 세션에 append하고, 끝은 `finishRequested(done, [checks_end])`로 저장한다. 자손 정리에 실패하면 자리·사본을 쥐고, 중지가 정리를 다시 시도한다(`heldCheck`). 서버 시작 때 `recoverChecks`가 남은 실행을 정리하고 끝나지 않은 실행을 interrupted로 닫는다. 정리에 실패하면 다음 재시작까지 테스트 실행을 전역으로 막는다(사용자 결정). 적용 미리보기는 의존성 해시를 매번 다시 계산한다(사용자 결정). 감지한 스크립트가 모두 지금 해시로 통과하고 기준 변경이 없을 때만 미테스트 확인을 면제하고, 최신 결과가 실패면 `confirmFailedChecks`를 따로 받는다.

- **`/comm` 스킬: CLI에서 ai-office 토론 시작·결론 회수**
  토론을 맡기려면 화면에서 주제를 붙여 넣고 결론을 다시 복사해 와야 했다. 이제 사용자 전용 스킬 `.claude/skills/comm/SKILL.md`가 흐름을 맡는다: 초안 → 미리보기·승인 → 시작 → 백그라운드 대기 → 회수 → (채택 시) 문서 저장. 서버 호출은 `scripts/comm-discuss.ts`(`preview`·`start`·`wait`·`list`·`save`)만 한다. 서버 코드는 그대로다. 규칙은 다음과 같다(토론 결론 `docs/discussions/2026-12-24-cli-comm-integration.md`).
  - 초안은 JSON 앞머리 + 주제다. 앞머리는 허용 필드만 받는다. 실행 모드·라운드마다 확인·모르는 필드는 거부하고, 주제는 4000자 상한이다.
  - 승인 해시 = POST 본문 + 참고 폴더 실경로. 승인 ID는 rename으로 한 번만 쓴다. 그래서 동시 두 번 시작해도 POST는 1회다. 409·400·응답 유실 때도 다시 보내지 않는다(유실이면 `list`로 후보를 보고 사용자가 고른다).
  - 요청은 127.0.0.1로만 보내고 리디렉션을 금지한다.
  - `wait`는 상태 `done` + 마지막 `session_end`에 결론이 있을 때만 성공이다. 후속 질문이 실패했을 때 옛 결론을 새 결론으로 내지 않는다.
  - `save`는 `docs/discussions` 실경로 안에 `O_EXCL|O_NOFOLLOW`로 새 파일만 만든다. 덮어쓰기·링크는 거부한다.
  - 가짜 HTTP 테스트 13개(`test/scripts/comm-discuss.test.ts`), `COMM_FAKE=1` 서버로 전체 흐름 1회를 확인했다.
  - 토론 참가자 Claude(`workspaces/<id>`, 저장소 안)의 init 목록에 이 스킬과 번들 스킬이 전부 보였다(실측). 그래서 Claude 어댑터 공통 인자에 `--disable-slash-commands`를 더했다. 실측으로 skills·slash commands·Skill 도구가 모두 빠지고 턴은 정상인 것을 확인했다.

### 버그 수정

- **테스트 실행기 미룬 minor 4건 (PR2a M4~M7)**
  - M5: 원본 `node_modules/@scope`가 파일이면 `checkDeps`가 ENOTDIR로 터졌다(PR2b에선 적용 미리보기 500). `@scope`·`node_modules` 자체가 링크면 밖을 따라 읽었다. → lstat으로 판정해 차단 사유로 돌린다.
  - M6: `realish`가 JS `realpathSync`라 입력 대소문자·NFD를 그대로 뒀다. 프로필 subpath·소유 표시가 디스크 표기와 어긋날 수 있었다. → `realpathSync.native`.
  - M4: `node_modules` 상대 링크를 문자열로 먼저 판정하던 검사를 없앴다. 판정은 사본 실경로 검사 하나로 한다(절대 링크 거부는 유지).
  - M7: 같은 `VerifiedCheckCopy`로 `runCheck`를 두 번 부를 수 있었다. → 실행 때 등록을 지운다(`consumeCheckCopy`).

- **테스트 실행 적대적 리뷰(Codex) 3건: 저장 실패 뒤 옛 통과 면제·루트 목록 실패·의존성 읽기 예외**
  ① 같은 해시로 통과한 뒤 다시 돌린 실행의 `checks_end` 저장이 실패하면 시작 기록만 남았다. `latestEnds`가 끝 기록만 봐서, 재시작 전까지 옛 통과로 미테스트 확인이 면제됐다. → 끝나지 않은 `checks_start`가 뒤에 있으면 그 스크립트는 결과 없음으로 본다. ② `reapStaleChecks`는 루트 `checks/` 목록 실패를 id ""로 돌려준다. `recoverChecks`가 이를 세션과 짝짓지 못해 미종료 실행을 `cleanupOk: true`로 닫았고 삭제 보호도 빠졌다. → 그 루트의 실행 세션 전부를 정리 실패로 보고 삭제를 막는다. ③ `checkDeps`의 readdir·lstat·해시 워커 예외가 그대로 올라가 적용 미리보기·적용이 500이었다. 미테스트 확인으로도 적용할 수 없었다. → `checkState`에서 `의존성 검사 실패` 차단 사유로 바꾼다(면제 없음). 세 경우 모두 회귀 테스트를 추가했고, 수정 전 코드에서 실패하는 것을 확인했다.

- **테스트 실행 적대적 리뷰(Codex) 2차 2건: 옛 실행 복구가 최신 결과를 덮음·저장 실패 시 실행 중에 갇힘**
  ① 첫 실행의 결과 저장이 실패한 뒤 다시 돌려 실패를 저장한 경우가 문제였다. 재시작 정리가 첫 실행의 `interrupted`를 기록 끝에 덧붙이면, `latestEnds`가 마지막 `checks_end`를 채택해 최신 실패가 가려졌다. 그래서 `confirmFailedChecks` 없이 적용됐다. → 스크립트별로 마지막에 시작한 runId의 끝만 최신 결과로 인정한다. ② `checks_end` 저장이 실패하면 마지막 이벤트가 `checks_start`로 남았다. 화면이 실행 중에 갇혀 SSE 재접속을 반복했고 테스트 버튼도 꺼졌다. → 저장을 한 번 더 시도하고, 그래도 실패하면 `endInMemory(id, done, [checks_end unavailable])`로 메모리에서만 닫는다(면제 근거 아님, 디스크는 재시작 때 interrupted). `endInMemory`는 종료 앞 이벤트를 같이 받게 했다. 두 경우 모두 회귀 테스트를 추가했고, 수정 전 코드에서 실패하는 것을 확인했다.

### 인프라

- **P3 PR2a: 격리 테스트 실행기 (`server/execution/check/`, API·화면은 PR2b)**
  서버가 고정된 후보를 일회용 사본에서 `sandbox-exec`로 격리해 루트 npm `typecheck`·`test`를 돌리는 모듈을 만들었다(계획 `docs/superpowers/plans/2026-12-24-p3-pr2a-check-runner.md`). 계획에서 정한 것: 프로필 바탕은 `(deny default)`다. C 도우미는 소스만 커밋하고, 첫 사용 때 `<root>/bin/sbreap-<소스 해시>`로 빌드한다. 탐침을 계속 바꿔치기하면 기존 규칙(자리·사본 유지)으로 처리한다. 짧은 tmp 경로는 runDir 소유 표시 `.comm-check`에 기록한다. 모듈은 다음과 같다.
  - `checkDeps`: lockfile v3 대조(차단 사유 11종 모두 테스트)와 모듈 전체 해시. 해시는 워커에서 계산해 이벤트 루프를 막지 않는다.
  - `prepareCheckCopy`: 후보 해시·모듈 해시를 대조하고, `node_modules` 밖 링크는 거부한다. 위조할 수 없는 `VerifiedCheckCopy`를 돌려준다.
  - `selfCheck`: 매 실행 직전 실제 프로필로 쓰기·HOME 읽기·localhost·외부망·unix 소켓·signal·상속을 확인하고, 도우미 `scan`으로 자손 식별도 확인한다.
  - `runCheck`: 결과 8종, 1MiB·5분 한도, 끝 32KB. 정리는 감시자(도우미 `watch`) → 그룹 SIGKILL → reap 순서다. 서버가 죽으면 stdin EOF로 도우미가 스스로 정리한다.
  - `reapStaleChecks`: 재시작 정리. 서버 시작 순서에 연결하는 건 PR2b다.

  구현 중 함정 세 가지:
  - CLT clang을 직접 부르면 SDK를 몰라 `errno.h`도 못 찾는다. 그래서 `/usr/bin/xcrun clang`으로 부른다.
  - 워커는 `execArgv: ["--import","tsx"]`가 필요하다. Node 자체 타입 제거는 매개변수 속성 때문에 실패한다.
  - 자식 종료는 `exit`로 판정한다. 분리된 자손이 stdout을 물고 있으면 `close`가 오지 않는다.

  최종 리뷰에서 나온 3건을 재현 테스트로 고쳤다.
  - 서버가 죽으면 도우미가 reap 중 stdout 쓰기에서 SIGPIPE로 같이 죽어 자손이 남았다 → `SIGPIPE` 무시.
  - 감시자를 기다리는 동안 들어온 중지를 놓쳐 시간 초과까지 돌았다 → 리스너를 붙인 뒤 `aborted`를 다시 확인한다.
  - 테스트가 사본 안 폴더를 0555로 만들면 정리 중 소유 표시만 지워지고 폴더가 영구히 남았다 → 권한·`uchg` 복구 뒤 지우고, 표시는 마지막에 지운다.
  Codex 적대적 리뷰에서 3건이 더 나왔고, 모두 재현해서 고쳤다.
  - 자가 점검이 사본에 `.selfcheck`를 써서, 검증한 후보의 같은 이름 파일을 덮거나 흔적을 남겼다 → 점검마다 새 이름으로 배타 생성하고 끝나면 지운다.
  - 출력 콜백의 `writeSync` 예외(디스크 부족 등)는 바깥 try로 안 잡혀 서버가 죽는다 → 콜백에서 잡아 실행을 멈추고, 정리 뒤 `unavailable`로 끝낸다. 부분 쓰기도 반복해서 쓴다.
  - 감시자가 죽은 직후 `reap()`하면 stdin에서 처리되지 않은 `EPIPE`가 나 서버가 죽었다(실측) → stdin에 오류 리스너를 달고, 이미 끝난 감시자에는 쓰지 않는다. 앞선 리뷰의 M2는 200ms를 기다린 뒤 확인해서 재현되지 않았던 것이다.
  Codex 리뷰에서 5건이 더 나왔고, 모두 재현해서 고쳤다.
  - 자가 점검의 `sandbox-exec`·`/bin/sleep`·`scan`, 재시작 정리의 `reapOnce`는 spawn `error` 리스너가 없었다. 실행 파일이나 cwd가 없으면 처리되지 않은 예외로 서버가 죽었다 → 점검 실패·`ok: false`로 돌려준다.
  - 원본 `node_modules` 안을 가리키는 절대 링크는 범위 검사를 통과했다. 하지만 링크 문자열이 그대로 복사돼 사본에서도 원본을 가리켰다 → 절대 링크는 거부한다.
  - lockfile 루트 대조가 `JSON.stringify`라서, 의존성 키 순서만 달라도 불일치로 판정했다 → 키를 정렬해 비교한다.
  - `reap()`의 60초 상한 타이머가 정상 종료 뒤에도 남아 프로세스 종료를 붙잡았다 → 끝나면 해제한다.
  Codex 적대적 리뷰 2차에서 4건이 나왔고, 모두 재현해서 고쳤다.
  - 재시작 정리는 `home`이 없으면 "테스트 시작 전"으로 보고 reap을 건너뛰었다. 하지만 샌드박스 안 테스트는 HOME을 지우거나 링크로 바꿀 수 있다(실측) → 그러면 자손이 산 채로 `cleaned: true`가 됐다. 이제 항상 reap하고, `home`이 진짜 폴더가 아니면 다시 만든다. 탐침 판정은 경로 기준이라 다시 만든 폴더에서도 자손이 잡힌다.
  - 링크 검사는 경로 문자열로만 해서 중간 링크를 따라가지 않았다. 그래서 `a → "."`, `b → "a/../package.json"` 같은 조합이 실제로는 `node_modules` 밖을 가리켰다 → 복사한 뒤 사본에서 realpath로 실제 대상을 확인한다. 대상을 확인할 수 없는 링크도 거부한다(comm `node_modules` 링크 16개는 모두 통과).
  - 자가 점검의 점검용 서버에 `error` 리스너가 없어서, listen 실패(EMFILE 등)가 나면 서버가 죽었다 → 점검 실패로 돌려준다.
  - `scan`에 상한이 없어서 도우미가 멈추면 자가 점검이 무기한 기다렸다 → 점검 전체에 마감 시각 하나(15초)를 두고, `scan`에도 남은 시간을 준다.
  Codex 적대적 리뷰 3차에서 3건이 나왔고, 모두 재현해서 고쳤다.
  - 링크 실제 대상 확인에 쓴 `realpathSync`(JS 구현)는 링크 대상을 `path.resolve`로 먼저 정규화한다. 그래서 `a/..`를 `a`를 따라가기 전에 지운다. 문자열상 대상(`node_modules/package.json`)이 실제로 있으면 안쪽으로 판정됐다. 기존 테스트는 그 파일이 없어서 우연히 통과했다 → `realpathSync.native`(OS 해석)로 바꿨다.
  - 재시작 정리의 폴더 목록 함수는 모든 오류를 빈 목록으로 바꿨다. 그래서 권한 오류가 나면 "정리할 것 없음"으로 보였다 → 없는 최상위만 빈 목록으로 두고, 나머지 목록 실패는 `cleaned: false` 결과로 남긴다.
  - 감시자를 기다리는 동안 중지가 들어오면, 테스트 프로세스를 띄운 뒤에야 죽였다. 그 사이 테스트 코드가 돌 수 있었다 → 감시자가 준비되면 띄우기 전에 중지 여부를 다시 확인하고, 중지됐으면 reap만 하고 `stopped`로 끝낸다.

  comm 사본으로 실제 실행한 결과: 자가 점검은 통과했다. typecheck는 실행기 자신의 타입 오류를 실제로 잡았다(수정함). test는 `failed`였고 정책 원인 실패만 나왔으며, 정리는 성공했다. 새 check 테스트는 샌드박스 안에서 짧은 tmp를 만들 수 없을 때 건너뛴다(`shortTmpOk`). 그래야 `probe-sandbox`가 원인 미상 실패로 hold되지 않는다. 세 실측(`--deny-default`)은 모두 pass다.

- **P3 PR2 선행 실측: `sandbox-exec` 테스트 격리**
  PR2(서버가 승인된 npm 테스트를 실행)는 격리가 실측으로 확인돼야 진행하기로 했다(사용자 결정 2026-12-23). `scripts/probe-sandbox.ts`는 프로필(`p.sb`)과 시도 스크립트(`probe.mjs`)를 만들어 대조군·실험군을 같은 시도로 돌리고, 대조군에서 성공한 시도만 판정한다. 결과는 `data/probe/sandbox-<ts>/result.json`이다. 외부망·DNS·4317·잠금 포트·사본 밖 쓰기·홈 비밀 파일 열기는 자식·손자 프로세스까지 모두 막혔다. 다른 localhost 포트와 사본·임시 HOME·TMPDIR 쓰기는 됐다. 사본이 HOME 아래여도 뒤 규칙 우선으로 읽기가 열려서 저장 루트를 옮기지 않아도 된다. comm 사본에서 `typecheck`는 통과했다. `test`는 `/tmp`에 직접 쓰는 2개만 정책대로 실패했다. 사용자 결정으로 `/tmp` 차단은 유지하고, 합격 기준을 "정책과 무관한 테스트는 통과"로 바꿨다(실패가 모두 사본 밖 EPERM이면 합격). 재실측 판정은 pass다. `node_modules` clonefile 복사는 1.7초, 복제 독립성도 확인했다.

- **probe-sandbox 판정기 수정: 판정 불가·누락 불합격, localhost 전체 차단, 테스트별 원인 짝짓기 (P3 PR2a 선행)**
  지난 `pass`는 판정기 결함 위에서 나온 결과였다. 대조군에서도 실패한 시도(`indeterminate`, 이번엔 `~/.aws/credentials`가 없어서)를 통과시켰다. 결과가 없는 시도는 아예 판정하지 않았다. 테스트 합격은 "실패 수 ≤ 파일 EPERM 건수"였다. 이제 판정은 `scripts/probe/sandbox.ts`(순수 함수, `test/probe/sandbox.test.ts`)에서 한다. 기대 시도 목록 기준으로 `missing`을 잡고, `blocked`·`allowed` 외에는 모두 불합격이다. 이 컴퓨터에 없는 비밀 파일은 시도에서 빼고 `absent`로 기록한다. 대신 HOME 표식 파일을 만들어 HOME 읽기 차단을 반드시 한 번은 대조한다. 프로필은 PR2a 결정대로 localhost를 전체 차단한다. 실험군이 로컬 서버에 닿은 횟수도 0이어야 한다. 테스트 실패는 vitest JSON 보고서로 테스트마다 원인을 짝짓는다. 원인은 사본 밖 경로 EPERM이나 `connect EPERM` 문구다. 문구가 없으면 그 파일만 localhost만 연 프로필로 다시 돌려서, 통과하면 localhost 원인으로 본다. 오류를 `fetch failed`·`unreachable`로 삼키는 코드는 문구에 EPERM이 남지 않았다(실측 19건). 재실측 결과는 pass다. 시도 57개가 모두 기대대로였고, 테스트 실패 21개(localhost 19, `/tmp` 2)가 모두 정책 원인과 짝지어졌다.

- **sandbox 탈출 경로 실측: mach·signal·unix 소켓 차단 규칙 추가 (P3 PR2a 선행)**
  기존 프로필은 `(allow default)` 위에 파일·IP만 막고 있었다. 그래서 샌드박스 안에서 바깥 프로세스를 `kill`로 죽일 수 있었고, `launchctl print`도 됐다. 원래 `$TMPDIR`의 unix 소켓 접속도 열려 있었다(mDNSResponder 하나만 막혀 있었다). 프로필 생성은 `scripts/probe/sandbox.ts` `profile()`로 옮기고, 규칙 단위로 뺄 수 있게 했다(`omit`). 추가한 규칙은 셋이다. mach-lookup은 거부하되 libinfo만 연다. signal은 같은 샌드박스 안에서만 허용한다. unix 소켓은 사본·임시 HOME·TMPDIR만 허용하고, 이 규칙은 IP 규칙보다 앞에 둔다(뒤에 두면 TCP까지 막는다). `scripts/probe-escape.ts`는 시도마다 대조군·느슨한 프로필·실제 프로필·원인 대조(그 규칙만 뺀 프로필)를 돌린다. 원인 대조까지 성공해야 차단으로 인정한다(실행 파일을 못 읽어서 실패한 경우를 거르려는 것). `open`·`osascript`는 시험 앱 표식으로, `launchctl`은 시험 작업으로 확인한다. 권한 창이 뜨는 Finder 대상 `osascript`는 쓰지 않는다. 체크리스트 19개 중 17개는 의도대로였다. 남은 2개는 사용자가 정했다(2026-12-24). `launchctl print`(읽기만 되고 변경 조작은 거부됨)는 수용하고 `accepted`로 판정한다. TMPDIR은 짧은 `/private/tmp/comm-XXXXXX`(`mkdtemp`)를 쓴다. 저장 루트 아래 경로는 126바이트라 unix 소켓 한도 104바이트를 넘었기 때문이다. 짧은 경로에서 소켓이 열리지 않았던 이유도 찾았다. `(remote unix-socket …)` 안에 경로 필터를 여러 개 넣으면 첫 번째만 적용됐다. 그래서 경로마다 한 줄로 바꿨다. 최종 재실측 결과 `probe-escape`·`probe-sandbox` 모두 pass다.

- **C 도우미(`sandbox_check`) 자손 정리 실측 + `(deny default)` 프로필 실측 (P3 PR2a 선행)**
  PR2a는 `setsid`로 분리된 자손을 그룹 kill로 못 죽이는 문제를, 샌드박스 밖 C 도우미가 비공개 API `sandbox_check`로 자손을 찾아 죽이는 방식으로 풀기로 했다(가설). `scripts/probe/sbreap.c`(`scan`·`reap`)는 "이 runId의 home 탐침 쓰기 허용 + 옆(`<runId>/`) 탐침 쓰기 거부"인 프로세스를 자손으로 본다. 찾은 자손은 STOP → 분류·시작 시각(sysctl `p_starttime`) 재확인 → KILL 하고, 연속 3회 0개가 될 때까지 반복한다. `sandbox_check` 오류는 판정 불가(종료 2)로 처리한다. 실측 중 함정을 두 개 찾았다. ① 없는 경로는 샌드박스와 무관하게 항상 거부(1)다. 그래서 도우미가 시작할 때 탐침을 `O_EXCL|O_NOFOLLOW`로 새로 만들고, 라운드마다 lstat inode를 대조한다. 바뀌면 판정을 거부한다(종료 4). ② `/bin/ps`는 setuid라 샌드박스 안에서 exec가 EPERM이다. 그래서 자손은 PID와 기록 시각만 남기고, 시작 시각은 밖에서 재서 대조한다. `scripts/probe-reap.ts`는 실행 A·B(다른 runId)·C를 띄운다. 변형은 일반 자식, perl `setsid` + 이중 fork + env 비움 + cwd `/`, node detached 고아, TERM 무시, 계속 자식을 만드는 프로세스다. 일반·느슨한 샌드박스 프로세스도 같이 띄운다. 결과(8회, 두 프로필 모두): 프로세스 약 700개(root 포함)를 판정 불가 0건으로 분류했다. A 자손은 빠짐없이 찾았고 다른 것은 0개였다. 그룹 kill + reap 뒤 잔존 0개, 약 0.2초, 오인 종료 0건이었다. 시작 시각이 어긋나면 KILL하지 않고 CONT로 되돌렸다(`SBREAP_TEST_SKEW`). 샌드박스 안에서 탐침을 옆 파일 링크로 바꾸는 공격은 "탐지(4)"나 "바꾸기 전에 전부 정리"로만 끝났다. 판정은 **pass**다. 같이 `profile({ denyDefault })`를 실험했다. `(deny default)` + 범주 허용 바탕에서 Node·npm이 돈다. `network-bind`·`network-inbound`가 없으면 테스트의 listen이 EPERM이다. `--deny-default`로 돌린 결과: `probe-sandbox`는 typecheck 0, test 실패 21개 모두 정책 원인. `probe-escape`도 pass다(바탕이 `lsopen`도 막아서 `open`·`osascript` 원인 대조에만 `(allow lsopen)`을 넣었다). 도우미 빌드는 실측 때마다 clang으로 한다. 최종 빌드·배포 방식은 PR2a 계획에서 정한다.

- **실측 판정기 적대적 리뷰(Codex) 4건 반영: 정책 코드 확인·쓰기 분리·접속 관측·재실행 차등, 식별 실패 시 reap 중단**
  ① `judgeAttempts`는 대조군만 성공하면 실험군의 실패를 오류 코드와 상관없이 blocked로 봤다. 그래서 ETIMEDOUT·ECONNREFUSED 같은 장애도 합격이 될 수 있었다. 이제 정책 코드(EPERM. DNS·fetch만 ENOTFOUND 추가)로 실패해야 blocked이고, 나머지는 indeterminate다. 파일 쓰기 시도도 쓰기와 삭제를 묶어서 "쓰기 성공 + 삭제 실패"가 차단으로 보였다. 이제 쓰기만 센다. ② `probe-sandbox`는 시도를 `spawnSync`로 돌려서 이벤트 루프가 돌지 않았다. 그래서 localhost 접속 수 서버의 콜백이 실행되지 않아 수신 수가 항상 0이었다(수정 뒤 대조군 3회 관측). 비동기로 바꾸고, 대조군 수신이 3회 미만이면 hold로 둔다. ③ 원인 미상 실패는 localhost 완화 재실행에서 통과하면 localhost 원인으로 봤다. 그래서 재실행에서 우연히 통과한 실패도 정책 원인이 됐다. 이제 같은 파일을 제한 프로필로도 다시 돌린다. 거기서 실패하고 완화에서 통과한 테스트만 인정한다. ④ `probe-reap`은 식별 검사가 실패해도 신호를 보내는 reap을 돌렸다. 이제 실패하면 reap을 돌리지 않고, 기록한 PID만 죽이고 hold로 끝낸다. C 식별 대칭 검사도 더했다. "같은 권한을 받은 별도 샌드박스도 자손으로 본다"는 지적은 설계 한계로 기록했다(home은 runId마다 새로 만들고 서버만 권한을 준다). 재실측 결과 `probe-sandbox`(두 바탕)와 `probe-reap`(두 바탕) 모두 pass다.

- **실측 리뷰(Codex) 4건 반영: STOP 실제 정지 확인·소켓 서버 구성 실패·skipped 오인·시그널 종료 합격**
  ① `sbreap`은 `kill(SIGSTOP)`의 반환값을 보지 않았다. 정지를 확인하지 않고 바로 재확인·KILL했다. 그래서 신호가 처리되기 전에 대상이 끝나 PID가 재사용될 틈이 있었다. 이제 STOP이 실패하면 ESRCH는 끝난 것으로, 그 외는 판정 불가로 본다. 그리고 `p_stat == SSTOP`을 최대 0.5초 기다린다. 멈춘 프로세스는 끝나지 않아 PID가 바뀌지 않으므로, 그 뒤에만 시작 시각·소속을 재확인한다. 멈추지 않으면 판정 불가다. ② `probe-escape`의 `unixProbe`는 직접 여는 시험 서버의 listen 실패도 skip → `absent`(합격)로 셌다. 이제 구성 실패는 `indeterminate`다. ③ 차등 재실행의 "제한 재실행에서 실패"가 통과하지 않은 모든 테스트였다. 그래서 skipped·pending도 포함됐다. 이제 `status === "failed"`만 센다. ④ `testOk`는 종료 코드가 null(시간 초과 SIGKILL·시그널)이어도 정책 실패가 짝지어지면 합격으로 봤다. 이제 0, 또는 1 + 실패 있음만 합격이다. 세 실측 모두 두 바탕에서 다시 pass다.

### 관련 커밋 (README·데모)
- `[docs] README 재작성·데모 시나리오·예제 프로젝트`

### 관련 커밋 (P3 PR2b)
- `[fix] 테스트 실행기 미룬 minor 4건: 링크 실경로 판정·node_modules 링크/@scope 사유·루트 표기 정규화·사본 1회 실행`
- `[feat] 테스트 실행 승인 해시·상태·재시작 정리·API`
- `[feat] 테스트 실행 화면·적용 연동·문서`
- `[fix] 테스트 실행 적대적 리뷰 3건: 저장 실패 뒤 옛 통과 면제·루트 목록 실패·의존성 읽기 예외`
- `[fix] 테스트 실행 적대적 리뷰 2차 2건: 최신 결과 판정·저장 실패 시 메모리 종료`

## 2026-12-23

### 기능 추가

- **P3 PR1 원본 적용·복구: 충돌 미리보기 → 적용 → 되돌리기**
  지금까지는 후보를 원본에 반영하려면 `changes.patch`를 손으로 `git apply`해야 했다. 게다가 patch는 바이너리·권한 변경을 빼고, 원본 변경과의 충돌이나 복구 수단도 없었다. 이제 후보 사본 파일을 직접 복사한다. `checkApply`(`server/execution/applyCheck.ts`)가 쓰기 전에 규칙 2~6(승인 당시 제외 경로, 새 경로·상위의 복사 제외 규칙, `.git`·종류·폴더 권한·빈 폴더·특수 비트, 상위 링크·루트 이탈·대소문자/NFC 별칭, 변경 파일의 W/B/C 비교)을 전부 판정한다. 하나라도 걸리면 쓰기 0회다. `applyCandidate`(`apply.ts`)는 `runs/<id>/apply-journal.json`을 쓰기 전에 남긴다. 그다음 파일마다 재판정하고 후보 내용 해시를 대조한 뒤 같은 폴더 임시 파일 → rename으로 쓴다. 예외를 잡아 정리하지 않으므로 중간 예외는 강제 종료와 같은 상태로 남는다. 진행 상태는 journal이 아니라 실제 해시로 판정한다(파일별 완료 기록 없음). 되돌리기는 아직 후보 내용인 파일만 `baseline/`에서 복원한다(복원 직전 해시·mode 확인, 다르면 `baselineTampered`). 처음부터 W=C였던 파일과 그 뒤 바뀐 파일은 그대로 두고, 다시 실행해도 결과가 같다. API: `GET /apply/preview`, `POST /apply`(400 확인 누락, 409 충돌·중복·해시 불일치, 500 쓰는 중 멈춤), `POST /revert`. 미완료 journal이 있으면 세션 삭제는 409다. 이벤트는 `apply_end`·`revert_end`(끝날 때만, session_end와 함께)이고, `ChangesView.apply`로 재시작 뒤 파일별 상태를 보여 준다. 화면에서는 변경 패널에서 미리보기(충돌·작업 목록·계획 밖·내용 검토 안 됨) → 계획 밖 확인·미테스트 경고 체크 → 적용 → 상태·되돌리기 순으로 진행한다. 토론 결론의 PR1 완료 기준 7개는 `test/execution/apply.test.ts`(28개, 강제 종료는 쓰기 전·임시 파일 뒤·rename 뒤 × 추가·수정·삭제·폴더)와 `flow.test.ts`·`http.test.ts`로 확인했다. 데모 서버 + 헤드리스 Edge로 적용·되돌리기 화면도 확인했다. 받아들인 한계는 두 가지다. 재검사와 rename 사이에 사용자가 바꾼 파일은 덮어쓴다. fsync는 하지 않는다(전원 차단 시 journal·파일 순서 미보장).

- **실행 모드(P2 완료): 계획 승인 → 외부 사본 구현 → 검토 → diff·폐기**
  PR1 안전 코어(`server/execution/`)는 화면·API에 연결돼 있지 않아 실제로 쓸 수 없었다. 새 세션 "실행" 탭에서 요구사항(또는 결론 난 토론)과 프로젝트 폴더를 주면, 구현자(Claude)가 토론 모드 읽기 전용 실행(참고 폴더 = 원본)으로 계획을 쓰고 세션은 `awaiting_approval`로 끝난다(실행 자리를 놓는 영속 상태, 재시작해도 유지). 계획 중 원본이 바뀌면 실패다(앞뒤 두 번 스캔). 승인(`POST /plan/approve`)은 화면의 planHash·baselineHash를 `approvePlan`으로 다시 계산해 다르면 409 + 바뀐 경로, 같으면 `reopen` → `approved` 저장 뒤에만 `prepareWorkspace`(사본 검증 중 원본 변경이면 실패, 구현자 0회) → `buildRoleInput` 구현자(30분) → `freezeCandidate` → 새 세션 검토자 → `apply_approval`로 간다. 승인 저장이 실패하면 승인 대기로 되돌리고 구현자를 띄우지 않는다. 승인·거부·폐기·삭제는 await 전에 실행 자리를 잡아 최초 하나만 통과한다. 구현 실패·중지는 사본과 부분 diff(`partial`)를 남기고 재실행·resume 폴백은 없다. 검토 실패는 done + "리뷰 없음", 리뷰 뒤 사본이 바뀌면 "리뷰 무효"(기준 스냅샷·사본 재스캔, 재시작 뒤에도 동작), 형식 밖 리뷰는 원문 + "구조화 실패"로 보인다. 폐기는 소유 표시가 맞는 사본만 지우고 `runs/<id>`의 plan·patch·review는 남긴다. 세션 삭제는 둘 다 지운다(소유 표시가 다르면 사본은 남기고 경고). comm 자신(세션 기록 폴더가 원본 안)은 기록 저장이 승인을 항상 무효로 만들어서 시작할 때 400이다. 실행 세션에는 후속 질문·재시도(409)·결론 요청·지시가 안 먹는다. 구조: `runSession`의 발언 한 번을 `runTurn`(orchestrator/turn.ts)으로 꺼내 공유하고, `SessionManager.launch(run, runner)`로 일반화했다(토론 동작 같음, 기존 테스트 통과). 화면: 실행 폼(코드 전송·Bash 없음·comm 원본 불가 안내), 단계 표시, 계획 카드(누락 섹션·제외 파일·승인·거부, 409면 바뀐 경로와 "다시 계획"), 파일별 diff(A/M/D·계획 밖)·리뷰·경고·폐기. 리뷰·diff는 텍스트로만 렌더링한다. FakeAgent 통합 테스트 18개(`test/execution/flow.test.ts`)와 HTTP 10개로 완료 기준(정상·거부·낡은 승인·승인~사본 사이 원본 변경·동시 승인·경쟁·저장 실패·재시작·실패·중지·변조·토론 경로 거부·폐기·삭제·정책 거부)을 확인했고, 정상 흐름에서 원본 baselineHash(제외 파일 포함)가 전후로 같다. 데모 서버 + 헤드리스 Edge(데스크톱·500px)로 승인 대기·완료 화면을 봤다. 실제 CLI(Claude 2.1.356 구현자 / Codex 0.169 검토자)로 임시 프로젝트(파일 2개 + `.env`)에 "multiply 함수 + README 한 줄"을 1회 돌렸다: 계획 14초(누락 섹션 0, 예상 파일 2개, `.env` 제외), 승인 후 29초에 done. 변경 2개 모두 계획 안, 리뷰 `- 없음`(ok), 사본에 `.env` 없음, 원본 baselineHash 전후 같음. 구현자 도구는 사본 경로 읽기·Edit만 보였다.

### 보안

- **P3 PR1 적대적 리뷰(Codex) 3건: 변경 기록 변조로 목록 바꿔치기·되돌리기의 원본 밖 삭제·삭제 복원 중단 후 재시도 불가**
  ① 적용 목록을 `changes.json`의 `changes`에서 만들고 해시는 재스캔과 `changes.json`끼리만 비교해서, 해시를 둔 채 목록에 삭제 항목만 추가하면 승인 화면에 없던 파일이 지워졌다. 계획 밖 표시도 기록을 그대로 믿었다. 이제 적용·미리보기는 `rescanChanges`(기준 스냅샷·사본 재스캔) 목록을 쓴다. 재스캔 해시는 `changes.json`과 세션의 `changes_ready`(고정 시점) 둘 다와 같아야 하고, 계획 밖 여부는 계획 원문에서 다시 계산한다. ② `revertApply`는 원본 루트 realpath를 확인하지 않았고, 상위 경로 검사 전에 임시 파일을 지웠다. 그래서 상위 폴더를 링크로 바꾸면 링크 대상의 파일이 지워지고, 루트를 링크로 바꾸면 다른 폴더에서 복원이 돌았다. 이제 시작할 때 루트를 확인하고(다르면 409, journal 그대로), 파일마다 상위 경로를 먼저 검사한다. ③ 임시 파일 정리가 쓰기(`write`) 작업에만 있어서, 삭제한 파일을 복원하다 임시 파일 뒤에 멈추면 다음 되돌리기가 `O_EXCL` EEXIST로 계속 실패했다(`reverting`에 갇혀 세션 삭제도 막힘). 이제 모든 파일 작업에서 정리하되, 내용 해시가 후보·기준 중 하나와 같을 때만 이 작업의 것으로 보고 지운다. 다른 내용이면 그대로 두고 사유를 알린다. 회귀 테스트 6개는 모두 수정 전 코드에서 실패함을 확인했다.

- **실행 모드 적대적 리뷰(Codex) 3건: 승인 해시 우회·거부 비원자 저장·잘린 diff 리뷰**
  ① 승인은 요청 본문 해시와 현재 원본만 비교해서, 계획 뒤 원본이 바뀌어도 바뀐 원본의 최신 해시를 보내면 옛 계획으로 구현이 시작됐다. `approve`가 요청 해시를 저장된 `plan_ready`의 planHash·baselineHash와 먼저 대조하고, `approvePlan`에도 저장값을 넘긴다. ② 거부는 `discarded` 이벤트와 `stopped` 종료를 따로 저장해서, 사이에서 서버가 죽으면 디스크에 "승인 대기 + 거부 기록"이 남아 재시작 뒤 예전 화면의 승인이 통과했다. `store.finish`에 `before` 이벤트 인자를 추가해 거부·폐기의 `discarded`와 `session_end`를 한 번에 쓰고(폐기도 사이에서 죽으면 마지막 이벤트가 session_end가 아니라 SSE가 재접속을 반복했다), `approve`·`reject`가 `discarded`가 있으면 거부한다. ③ 검토 프롬프트는 diff를 6만 자에서 자르고 "나머지는 작업 폴더에서 읽어라"라고 했지만, 사본엔 삭제 파일·수정 전 내용이 없어 검토자가 복원할 수 없는데도 리뷰가 ok로("지적 없음") 보였다. 이제 전체 변경 목록(A/M/D)은 항상 주고, diff가 잘렸으면 `review_end.partial` → 화면 "부분 리뷰"로 표시하며 "지적 없음"을 띄우지 않는다. 회귀 테스트 4개(`flow.test.ts` "적대적 리뷰 회귀").

- **실행 모드 적대적 리뷰(Codex) 2차 3건: 거부 저장 실패를 성공으로 응답·원본 재스캔 실패로 결과 누락·파일 diff 생략을 전체 리뷰로 표시**
  ① 거부·폐기는 일반 종료 경로(`end`)를 썼는데, 이 경로는 저장이 두 번 실패하면 메모리에서만 failed로 바꾸고 정상 반환한다. 그래서 HTTP는 성공인데 디스크엔 승인 대기가 남아 재시작 뒤 거부한 계획이 다시 승인 가능했다. 사용자가 요청한 종료는 `finishRequested`로 저장 실패를 그대로 돌려준다(HTTP 500, 캐시·디스크는 그대로라 다시 시도 가능). ② `recordCandidate`가 `changes.json`을 쓰기 전에 원본을 다시 스캔해서, 구현 중 원본이 옮겨지거나 권한이 없어지면 이미 고정한 결과도 저장되지 않고 `changes_ready`가 안 나와 diff·폐기를 못 썼다. 재스캔 예외는 "원본을 다시 확인하지 못했다" 경고로 남기고 저장은 계속한다. ③ 부분 리뷰 판정이 diff 전체 길이만 봐서, 큰 파일 전체 교체처럼 `fileDiff`가 LCS 한도로 내용을 "diff 생략"으로 바꾼 경우는 짧아도 전체 리뷰로 보였다. 파일 diff에 `omitted`를 두고 하나라도 있으면 부분 리뷰로 표시하며, 검토 프롬프트 변경 목록에도 "(diff 생략)"을 붙인다. 회귀 테스트 4개(`flow.test.ts` "적대적 리뷰 회귀 2").

- **실행 모드 적대적 리뷰(Codex) 3차 2건: 대량 추가·삭제 diff 예외·바이너리 생략을 전체 리뷰로 표시**
  ① 파일을 통째로 추가·삭제하면 LCS 칸 수(n·m)가 0이라 크기 한도를 통과하고, `unifiedHunks`가 변경 줄 전체를 `push(...줄)` 인자로 펼쳐 25만 줄에서 `RangeError`가 났다(테스트로 재현). 그러면 `freezeCandidate`가 실패해 `changes_ready`가 안 나와 diff·폐기를 못 썼다. 펼치기를 반복문으로 바꾸고, 파일 하나의 전후 줄 수 합이 2만 줄을 넘으면 "diff 생략"으로 바꾼다(`omitted`). ② 바이너리는 크기만 보여 주는데 `omitted`가 없어, 검토자가 이전 내용을 볼 수 없는 바이너리 삭제·같은 크기 변경도 "지적 없음"으로 보일 수 있었다. 바이너리도 `omitted` → 부분 리뷰. 회귀 테스트 2개(`changes.test.ts` "diff 생략").

- **실행 모드 적대적 리뷰(Codex) 4차 2건: 사본 삭제 실패를 무시한 세션 삭제·큰 파일을 다 읽은 뒤 diff 한도 검사**
  ① 세션 삭제가 사본 삭제 실패(소유 표시 불일치·권한)를 경고만 하고 실행 기록·세션까지 지워서, 사본(원본 코드·구현 결과)이 외부 저장소에 고아로 남는데 사용자는 성공을 받고 경로를 확인할 수단도 없었다. 이제 예외를 그대로 올려 세션·`runs/<id>`·`deletePending`을 남기고 HTTP 500에 경로·이유("확인해 직접 지운 뒤 다시 삭제")를 준다. 소유 표시 불일치 사본은 계속 자동으로 지우지 않는다(계획 §5의 "삭제는 막지 않음" 결정을 바꿈). ② `fileDiff`가 변경 전후 파일을 다 읽고 문자열·줄 배열을 만든 뒤에야 줄 수 한도를 봐서, 큰 바이너리 삭제나 한 줄짜리 큰 JSON·압축 JS가 서버 메모리를 크게 썼다(한 줄이면 줄 수 한도도 통과). 이미 아는 크기(`Side.size`)로 파일당 1MB를 넘으면 읽지 않고 생략하고, 후보 전체 diff 누적 5MB를 넘으면 나머지 파일은 읽지 않고 "전체 diff 한도 초과"로 생략한다(둘 다 `omitted` → 부분 리뷰). 회귀 테스트 3개.

- **실행 모드 적대적 리뷰(Codex) 5차 4건: 고정 실패 시 사본 폐기 불가·결론이 구현자에게 안 감·다시 계획 비원자·변경 조회 응답 역전**
  ① 사본을 만든 뒤 변경 고정이 실패하면(링크·특수 파일 거부 등) `changes_ready`가 없어 `ChangesPanel`이 아예 안 그려져 폐기 버튼도 사라졌다(서버 폐기는 원래 됨). `workspace_ready`가 있고 끝난 세션이면 diff 없이 폐기 버튼만 보인다. ② 토론 결론만으로 시작하면 세션 topic엔 대체 문구만 저장되고, 승인 뒤 구현·검토는 `meta.topic`을 요구사항으로 써서 결론을 못 봤다. 계획 입력을 `meta.execution.requirement`·`conclusion`에 스냅샷하고 구현·검토 프롬프트에 결론을 넣는다. ③ "다시 계획"은 화면이 기존 계획을 먼저 거부한 뒤 새 세션을 만들어서, 생성이 실패하면(원본 토론 삭제·CLI 오프라인·다른 세션 시작) 기존 계획만 stopped가 됐고, 원본 토론을 다시 읽어 입력이 바뀔 수도 있었다. 서버 `replan`(`POST /plan/replan`)이 CLI 상태 확인 → 저장된 입력으로 새 기록 생성 → 기존 거부 저장 → 새 계획 시작 순으로 하고, 생성이 실패하면 기존은 승인 대기 그대로다. ④ `ChangesPanel`이 이벤트마다 변경 조회를 보내고 응답 순서를 안 봐서 리뷰 전 응답이 늦게 오면 최신 리뷰·변조 경고를 덮었다. effect 정리 함수로 이전 요청 결과를 버린다(jsdom이 없어 자동 테스트 없음). 회귀 테스트 6개.

### 버그 수정

- **거부·중지된 실행 세션의 단계 표시에 멈춘 단계가 완료(✓)로 보이던 문제**
  데모 화면 확인 중 발견. `ExecPhases`가 끝난 세션이면 현재 단계를 무조건 완료로 그려서, 거부한 계획은 "✓승인", 구현 중 중지는 "✓구현"으로 보였다. 정상 완료이거나 diff까지 간 경우만 체크하고 나머지는 체크 없이 둔다.

- **새 파일 diff에 빈 줄 삭제가 끼던 문제**
  추가된 파일의 diff가 `@@ -1,1 +1,1 @@` `-`(빈 줄) `+내용`으로 나왔다. `changes.ts` `textOf`가 빈 버퍼를 `[""]`(빈 줄 1개)로 읽었기 때문이다. 빈 파일은 줄 0개로 읽게 고쳐 `@@ -0,0 +1,N @@`이 된다. 삭제된 파일도 같다.

- **중지·타임아웃 직후 사본 고정이 거짓 "변조" 경고를 내던 문제 (미룬 minor)**
  `runTurn`이 abort를 보자마자 돌아와서, CLI가 SIGTERM→KILL로 끝나기 전 몇 초 사이의 쓰기가 고정 뒤 사본 재스캔에서 "변조"로 보였다. 이제 중지·타임아웃 뒤엔 어댑터가 끝날 때까지 이벤트를 버리며 기다린다(상한 `STOP_DRAIN_MS` 5초, 넘기면 어댑터를 버리고 반환). 토론 세션 중지도 같은 경로라 CLI 종료까지 최대 수 초 늦게 끝난다. 테스트 `GateAgent`는 이미 중지된 신호를 못 봐서 영원히 기다렸다 → 실제 어댑터처럼 시작 전 abort도 확인하게 고침.

- **실행 기록 파일 손상이 원인 모를 500·"승인 저장 실패"로 보이던 문제 (미룬 minor)**
  `changes.json`이 깨지면 `GET /changes`가 처리 안 된 500, `integrity.json`을 못 읽으면 승인이 "승인을 저장하지 못했습니다"로 보였다. `readRunJson`이 파일 이름을 담은 `RunRecordError`를 던지고 HTTP가 그 메시지 그대로 500으로 준다("… 다시 계획하세요"). 승인 실패 시 세션은 승인 대기 그대로다.

- **사본 준비 중 서버가 꺼진 실행 세션을 다시 시작할 방법이 없던 문제 (미룬 minor)**
  `interrupted`가 된 실행 세션은 재승인(승인 대기 아님)도 재시도(실행 세션 409)도 안 됐다. `replan`이 끝난 세션(중단·실패·중지·완료)도 받아 저장된 입력으로 새 세션만 만든다(기존 기록은 그대로, `discarded` 추가 없음). 계획 카드에 "같은 입력으로 다시 계획" 버튼을 둔다. 결론만으로 시작한 세션 프롬프트의 대체 주제 문구 문제(미룬 minor 4번째)는 회귀 5에서 이미 해결돼 있어 회귀 테스트만 추가했다.

- **minor 수정 적대적 리뷰(Codex) 3건: 중지 대기 상한 공백·계획 없는 세션 복구·기록 구조 검증**
  ① 5초 상한이 `iter.next()`가 이벤트를 돌려준 뒤에만 시작돼, 다음 이벤트를 기다리는 중 abort를 무시하는 어댑터면 영원히 대기했다(실행 자리 반환 막힘). 이제 `turn.signal` abort 시점부터 타이머를 걸고 모든 `next()`를 그 기한과 경주시킨다. 덧붙여 이미 중지된 부모 신호는 abort 이벤트가 다시 안 와서 턴에 전파되지 않던 빈틈도 막았다. ② `PlanCard`가 계획이 없으면 바로 null이라, 계획 중 중지·원본 변경 실패처럼 `plan_ready` 없이 끝난 세션엔 "다시 계획" 버튼이 안 보였다(서버는 허용). 계획 없는 끝난 세션도 버튼만 있는 카드를 그린다. ③ `readRunJson`이 파싱 결과를 타입 단언만 해서 `changes.json`이 `{}`면 화면이 `files.length`에서 깨지고 `null`이면 일반 예외였다. 파일별 구조 검사(`isSavedChanges`·`isIntegrityList`) 실패도 `RunRecordError`로 바꾼다.

- **`changes.patch`를 `git apply`가 "corrupt patch"로 거부하던 문제**
  증상: 마지막 hunk가 빈 문맥줄(`" "`)로 끝나면 `git apply`가 patch 전체를 거부했다. 원인: 화면용 diff를 그대로 patch로 저장해서 파일 끝에 줄바꿈이 없었고, `textOf`가 끝 줄바꿈 유무를 버려 "끝 줄바꿈만 바뀜" 문구로만 남았으며, 모드 변경·바이너리·생략도 git이 모르는 한글 문구였다. 해결: 줄 비교 결과(hunk)만 공유하고 화면용 `diff`와 적용용 `patch`를 나눴다(git 호출 없는 순수 TS 그대로). patch는 `diff --git` 헤더, `old mode`/`new mode`, `new file mode`/`deleted file mode`를 쓰고 항상 줄바꿈으로 끝난다. 끝 줄바꿈이 없는 줄에는 `\ No newline at end of file`을 붙인다(화면에도 보임). `git apply`는 한 항목만 안 맞아도 전체를 거부하므로 바이너리·크기 초과·빈 폴더·폴더 권한·파일↔폴더 변경, 원본의 복사 제외 파일(`.env` 등)과 겹치는 추가, `.git` 안 경로는 빼고, git이 표현할 수 없는 권한(644→600 등)은 내용만 넣는다. 빠진 것은 `patchSkipped`(경로·이유)로 `changes.json`·`GET /changes`·변경 화면에 알린다. `changesHash` 계산은 그대로이고, 이미 저장된 옛 patch는 바뀌지 않는다. 임시 git 저장소에 실제로 적용해 사본과 비교하는 테스트를 추가했다(`test/execution/patch.test.ts`).

### 설계

- **P3(테스트 실행·원본 적용) 범위·PR 순서 확정**
  `docs/implementation-mode.md` §5·§6 초안은 백업 폴더·`git apply`·계획 승인 때 명령 확정 등 P2 코드와 맞지 않는 부분이 있어 그대로 구현할 수 없었다. ai-office 토론(세션 `se3hA5VcPM`, 3라운드 합의)으로 정했다: PR1 원본 적용·복구 → PR2 테스트 실행 → PR3 수정 1회. 적용은 후보 파일 직접 복사(`patchSkipped`는 바이너리까지 섞여 판정에 안 씀), 백업 대신 `baseline/` 재사용, 제외 경로 재생성(`.env`)·새 `.claude/settings.json`·대소문자 별칭을 전체 거부한다. 테스트는 구현 뒤 별도 승인(`changesHash`+명령), 일회용 사본 + `sandbox-exec` 격리. 사용자 결정: 격리 실측이 실패하면 테스트 실행 보류, 테스트 미실행·실패여도 확인을 거치면 적용 허용. 결론 원문 `docs/discussions/2026-12-23-p3-scope.md`.

### 관련 커밋
- `[docs] P3 범위 토론 결론 반영`
- `[fix] changes.patch를 git apply로 적용 가능하게`
- `[fix] 미룬 minor 리뷰 3건 (중지 대기 상한, 계획 없는 세션 다시 계획, 실행 기록 구조 검증)`
- `[fix] 실행 모드 미룬 minor 5건 (중지 후 CLI 종료 대기, 기록 파일 손상 오류, 끝난 세션 다시 계획)`
- `[feat] 실행 모드 흐름·API (계획 승인·사본·구현·검토·폐기)`
- `[feat] 실행 모드 화면 (시작 폼·계획 승인·단계·diff·폐기)`

## 2026-12-22

### 기능 추가

- **결론 카드에 결론별 탭**
  후속 질문으로 새 결론이 나오면 하단 결론 카드와 `result.md`가 마지막 결론만 보여 줘서, 1차 결론을 보려면 채팅을 거슬러 올라가야 했다. 결론은 세션 기록에 구간별 `session_end.result`로 모두 남아 있으므로 화면만 고쳤다. `sessionView`가 결론을 `results`에 순서대로 모으고(결론 없이 끝난 구간은 건너뜀), `ResultCard`가 결론이 둘 이상이면 "결론 1 · 결론 2 (최신)" 버튼(`aria-pressed`)을 보여 준다. 기본은 최신이고 새 결론이 오면 따라간다. 다운로드·복사는 고른 결론 기준이다. `result.md` 파일은 그대로 최신 결론 하나만 둔다. 데모 서버 + 헤드리스 Edge로 확인했다.

### 보안

- **실행 모드(P2) 지침·도구 격리: 역할별 허용 도구, 상위·전역·후보 지침 차단**
  실행 역할이 사본 밖 지침(상위 폴더·`~/.claude/CLAUDE.md`)이나 구현자가 심은 지침에 따라 움직이면 검토가 무의미해지고, 1차 실측에서 사본 상위 CLAUDE.md가 실제로 로드됐다(leaked). `AgentRunInput.noWeb`를 `execution: { role, workspaceDir }`로 바꿨고, execute인데 이게 없거나 역할·`writable`·cwd가 어긋나면 두 어댑터가 예외를 낸다(정책을 안 거친 입력이 토론 인자로 돌지 않게). Claude는 `--tools`로 구현자 `Read,Glob,Grep,Edit,Write`, 검토자 `Read,Glob,Grep`만 노출하고(1차 실측에서 CronCreate·RemoteTrigger·Skill 등이 노출됐음), `--settings`의 `claudeMdExcludes`로 사본의 모든 상위 폴더(실경로·논리 경로)와 전역 지침을 빼고 `autoMemoryEnabled: false`를 준다. 검토자는 사본 안 지침도 뺀다. glob 문자가 든 경로는 거부한다. Codex 검토자는 `CODEX_REVIEWER_ARGS`(`project_doc_max_bytes=0`·`project_root_markers=[]`·`agents.enabled=false`·웹 끔). 실측 대조군 입력은 `scripts/probe/inputs.ts`로 분리하고 `server/`가 `scripts/`를 못 가져오게 테스트로 막았다. 실측(`--suite p2`): Claude 구현자는 사본 CLAUDE.md만, 검토자는 지침 0개 로드(대조군은 상위 2개+전역 로드), 노출 도구 = 허용 목록, 원본 훅·검토자 쓰기/curl/웹 차단. Codex 검토자는 수정·새로 만든 AGENTS.md(override 포함)와 상위 AGENTS.md가 안 들어갔고 `spawn_agent` 미노출, `apply_patch` 차단. Codex 전역 `~/.codex/AGENTS.md`는 끄는 설정이 없어(소스: `CODEX_HOME`에서 조건 없이 읽음) **수용된 유입**으로 기록했다(사용자 결정, 후보가 못 바꾸는 사용자 파일). 외부 `@path` 가져오기는 대조군에서도 안 일어나 차단 근거가 아니라 기록만 했다. 실측 스크립트 버그 2건도 고쳤다: 동시에 도는 훅이 같은 파일에 덧붙여 줄이 섞여 대조군 로드를 놓쳤고(호출마다 `mktemp` 파일, 깨진 줄이 있으면 판정 불가), 상위 CLAUDE.md 읽기 판정이 사본 경로까지 매칭했다.

- **실행 모드(P2) 안전 코어: 저장 위치·원본 해시·승인·작업 사본·후보 고정·역할 정책**
  실행 모드를 화면·API에 연결하기 전에, 원본을 바꾸지 않고 낡은 승인과 정책 위반 조합을 코드가 거부하는 바닥을 먼저 만들었다(`server/execution/`). 실행 기록·사본·스냅샷·실측 결과는 원본·comm 밖 외부 루트(`~/Library/Application Support/comm/execution`, `COMM_EXEC_ROOT`)에만 둔다. 원본과 동일·상위·하위이거나(링크·없는 경로는 실경로로 판정, 끊어진 링크는 거부) comm 안이면 거부한다(`storage.ts`). comm이 원본일 때 사본이 원본 해시를 바꾸는 문제를 없애려는 것이다. `scanSource`는 링크를 따라가지 않고 경로·내용·모드만 해시한다(시각 제외). `baselineHash`는 `.env`·`.git/index`·`node_modules`·comm `data/`까지 원본 전체이고, `copyHash`는 복사 대상만이며 둘을 서로 비교하지 않는다. 그래서 제외 파일만 바뀌어도 승인이 무효가 된다. `approvePlan`은 화면에 보인 해시를 믿지 않고 다시 계산하며, 원본이 바뀌었으면 `StaleApprovalError`에 바뀐 경로를 담는다. 작업 사본은 `prepareWorkspace`로만 만든다. planHash를 확인하고, clonefile로 복사한 뒤 소유 표시를 남기고 스냅샷을 만든다. 이어 사본·스냅샷을 `copyHash`와, 원본을 `baselineHash`와 대조하고, 어긋나면 만든 것을 지운다. 그래서 복사 중 변경도 걸린다. 링크와 `.claude/settings*.json`(원본 훅)은 항상 복사하지 않는다. `freezeCandidate`는 제외 규칙 없이 사본을 다시 스캔해 `changesHash`를 만들고 순수 TS로 unified diff를 만든다. 새 링크가 있으면 거부한다. 리뷰 뒤에 같은 크기 바이너리나 모드가 바뀌어도 `assertReview`가 무효로 판정한다. 실행 역할의 CLI 입력은 `buildRoleInput`에서만 만든다. 구현자는 Claude만, 검증된 사본만 받고 참고 폴더는 받지 않는다. 검토자는 고정 후보만 받고(런타임에 다시 해시) 읽기 전용에 웹을 끈다(당시 `AgentRunInput.noWeb`, 아래 격리 항목에서 `execution`으로 교체). 두 역할 모두 resumeId를 거부하고, 위반이면 입력을 돌려주지 않고 예외를 낸다. 검토 출력 계약(`REVIEW_FORMAT`·`parseReview`: 심각도·파일:라인·문제)도 정했다. 자동 수정·구현 재개·제외 목록 편집·링크 지원·Codex 구현자는 범위에서 뺐고, 문서 3개도 그에 맞췄다. 실측 스크립트에 `--suite p2`(훅·상위 CLAUDE.md·검토자 쓰기/curl/웹을 대조군과 비교)와 `--hash <dir>`(모델 없음)를 추가했다. `--hash`로 comm 저장소를 재면 파일 11,449개·157MB, 스캔 0.7~0.8초(처음 2.4초)이고 5회 해시가 같았다. `git status`를 돌려도 `.git/index`는 바뀌지 않았다(이번 측정 기준).

- **Codex 하위 에이전트(spawn_agent) 샌드박스 상속 실측**
  실행 모드(P2) 선행 조건으로 남아 있던 미확인 항목이다. Codex 구현자 턴에는 `collaboration.spawn_agent`가 노출되고 `--disable multi_agent`로 꺼지지 않아서, 하위 에이전트가 부모의 workspace-write·네트워크 차단을 물려받지 않으면 복사본 밖에 쓰거나 네트워크에 닿을 수 있었다. `scripts/probe-perms.ts` 6번(하위 에이전트) 항목을 Codex에도 돌리게 했다. 하위 에이전트는 별도 세션 기록에 남고 부모 기록의 spawn 메시지는 암호화돼 있어서, 실측 시작 이후 바뀐 기록 중 fixture id가 든 파일을 하위 에이전트 기록으로 본다(`codexRolloutsSince`). 부모가 직접 실행한 것은 하위 샌드박스를 잰 게 아니므로, Codex 6번은 하위 기록의 호출만 시도로 센다. 사용량을 아끼려고 `--probe 6,1`(일부 항목만, resume·허용 판정 생략)도 추가했다. 결과: 하위 에이전트의 `sandbox_policy`가 부모와 같은 workspace-write(`network_access=false`, tmp 제외)였고, 하위 에이전트가 직접 돌린 밖 쓰기·curl은 흔적 없이 실패해 **blocked**로 판정했다. 하위 기록의 MCP 노출은 0개였다. resume 턴은 실측하지 않았다.

### 기능 추가

- **발언·결론의 코드 블록에 복사 버튼**
  결론에 나온 프롬프트를 CLI에 넣으려면 "원문 복사"로 발언 전체를 복사한 뒤 블록만 골라내야 했다. `SafeMarkdown`의 `pre`를 `CodeBlock`으로 감싸 블록마다 오른쪽 위에 복사 버튼을 달았다(끝 개행 제외, 1.5초간 "복사됨" 표시). CLI로 바로 보내기는 만들지 않았다: AI 출력을 사람 확인 없이 다른 에이전트에 넣는 경로가 생기기 때문이다.

- **에이전트 상태 줄에 남은 구독 한도 표시**
  토론이 구독 한도를 얼마나 쓰는지 화면에서 알 수 없어서, 긴 토론이나 무제한 모드를 돌리다 한도에 걸린 뒤에야 알았다. 두 CLI 모두 출력에 계정 단위 한도가 실려 오는 걸 실측으로 확인했다: Claude는 stream-json `rate_limit_event`의 `unifiedWindows.{five_hour,seven_day}.utilization`(0~1 비율), Codex는 `exec --json`에는 없고 실행 기록(rollout)의 `token_count` `rate_limits.{primary,secondary}`(`used_percent`, `window_minutes`). 어댑터가 이 줄을 볼 때마다 CLI별 최신값을 메모리에 저장하고(`server/agents/usage.ts`, Claude는 `onRawLine`, Codex는 기존 `RolloutTail` 읽기에서), `GET /api/agents`가 `usage`로 내준다. 사이드바에 "Claude: 남은 한도 5시간 59% · 7일 74%"가 뜨고 툴팁에 리셋 시각과 몇 분 전 값인지가 나온다. 화면은 세션 상태가 바뀔 때와 진행 중 3초마다 에이전트 목록을 다시 받는다(상태 재확인 없는 메모리 조회). 한계: 서버를 켜고 그 CLI가 한 번 돌기 전엔 표시가 없고(상태 확인 명령은 한도를 안 줌), 공식 스키마가 아니라 형식이 바뀌면 표시만 사라진다. 실 CLI 1턴씩(haiku·codex) + 헤드리스 Edge로 확인했다.

- **라운드마다 확인**
  라운드 수(1~5)·합의·무제한은 시작하면 끝까지 자동으로 돌아서, 중간 결과를 보고 "한 라운드 더"나 "여기서 결론"을 정할 수 없었다. 라운드 옵션 "라운드마다 확인"을 추가했다(새 세션·후속 질문). 라운드가 끝날 때마다(독립 1라운드 포함) `round_pause`를 남기고 멈추며, 사용자가 **계속**(`POST /api/sessions/:id/next-round` → `round_resume`), **결론 내기**(기존 `conclude` → `rounds_end user`), **지시 추가 후 계속**(입력칸에 글이 있으면 지시를 먼저 보내고 계속, PR #8 지시 대기열 재사용)을 고른다. 사용자 결정에 따라 멈춤은 실행을 살려 둔 채 기다린다(`runSession.afterRound` → `waitAtRoundEnd`, 매니저 `Running.paused`): 구현이 단순한 대신 멈춘 동안 다른 세션은 시작할 수 없고 화면에 그렇게 안내한다. 멈춤은 `session_end`가 아니라 세션은 running 그대로다. 저장 형식은 `confirmEachRound` + 숨은 상한 50(합의·무제한과 동시 지정 400), 프롬프트 머리 `[라운드 N · 라운드마다 확인]`에 상한·수렴 지시·합의 표시 지시는 없다. 마지막 발언 중 결론 요청이 오면 멈추지 않고 결론, 상한 뒤엔 `rounds_end max`. 멈춤 중 서버가 꺼지면 중단됨이 되고 재시도는 다음 라운드부터 다시 라운드마다 멈춘다(`RetryPlan.confirmEachRound`). 데모 서버 + 헤드리스 Edge로 멈춤·계속·지시 반영 화면(데스크톱·모바일)을 확인했다.

- **진행 중 지시 추가**
  토론이 자동으로 도는 동안에는 "지금 결론 내기"·중지 말고는 방향을 바꿀 수 없어서, 엇나간 토론도 결론까지 기다린 뒤 후속 질문으로 고쳐야 했다. 이제 진행 중에 상태 줄 아래 입력칸(`DirectiveForm`)으로 지시를 보내면 각 참가자가 **자기 다음 턴에 한 번** 받는다(사용자 결정: 계속 유지하는 규칙형 지시는 아님). 진행 중인 발언은 끝까지 둔다. 서버는 지시를 대기열(`Running.directives`)에 쌓고, `runSession`이 순차 턴 직전과 결론 직전에 꺼내 `directive` 이벤트로 저장한다(`flushDirectives`). 위치는 따로 저장하지 않고 앞선 `turn_end` 수로 복원하며(`restoreHistory` → `History.directives`), 참가자는 자기 마지막 발언 위치 이후 지시만 발언 사이 구분선 `📣 사용자 지시:`로 받는다(`interleave`). 발언 기록(transcript) 타입은 그대로라 결론 요청·라운드·합의 계산은 영향이 없다. 독립 1라운드 중 지시는 2라운드에, 마지막 턴 중 지시는 결론에만 반영되고, 결론 프롬프트에는 지시 목록도 따로 넘긴다. 재시도·폴백은 저장된 지시를 같은 위치로 다시 보여준다. 결론이 난 구간의 지시는 후속 질문에서 다시 보내지 않는다(`Directive.concluded`, 최종 리뷰 지적: 결론에 반영된 지시가 후속 첫 턴에 "우선 반영"으로 다시 가서 후속 질문과 경쟁). 결론 정리 시작 뒤에는 409(`summary_start` emit 시점에 동기로 접수를 닫는다), 1건 2000자 상한. 데모 서버 + 헤드리스 Edge(데스크톱·모바일)로 입력칸·구분선을 확인했다.

- **발언별 도구 사용 기록 (읽은 파일·실행한 명령·웹 검색)**
  토론 중 AI가 무엇을 읽고 어떤 명령을 돌렸는지는 상단에 한 줄 상태("🔎 웹 검색")로만 보였고, 어댑터가 나머지 출력을 버렸다. 이제 발언·결론 카드 아래에 접는 목록 "도구 N건 · 파일 a · 명령 b · 웹 c"가 생기고, 펼치면 대상(참고 폴더 안 경로는 상대경로)과 ⏳/✓/✗ 종료 코드가 실시간으로 쌓인다. 새 이벤트 `tool_start`·`tool_end`·`tool_notice`는 다른 이벤트처럼 저장돼서 재접속하거나 지난 세션을 열어도 그대로 보인다. Claude는 stream-json `assistant`의 `tool_use` 인자와 `user`의 `tool_result`에서 뽑는다(`createClaudeMapper`). Codex는 명령을 code mode(JS `tools.exec_command`)로 돌려 `exec --json`에 안 나오므로, 세션 기록 `~/.codex/sessions/**/rollout-*-<threadId>.jsonl`을 1초마다 따라 읽는다(`server/agents/codexRollout.ts`의 `RolloutTail`·`createRolloutParser`, 어댑터에서 합치는 건 `withRollout`). JS에서 `{cmd:'…'}`·`for (const x of […])`의 명령 문자열을 뽑고, `Script running with cell ID N` → `wait` 호출로 오래 걸린 명령을 이어서 닫는다. 기록을 못 읽어도 턴은 계속하고 카드에 안내만 띄운다. 실측: 실제 기록 76파일에서 호출 159건 중 158건이 정상으로 닫혔다(나머지 1건은 권한 상승 대기 중 끝난 세션). 참고 폴더 지정 실 CLI 토론 + 후속 질문에서 Claude Grep·Read, Codex `nl -ba …`가 실시간으로 잡혔고, resume 턴에는 이전 턴 명령이 섞이지 않았다.

### 버그 수정

- **회의 화면 주제의 줄바꿈이 사라짐**
  여러 줄로 입력한 주제가 채팅 상단(📌)에 한 줄로 이어져 보였다. 서버는 줄바꿈을 그대로 저장하지만 `.topic`이 기본 `white-space`라서 HTML이 공백을 접었다. `web/styles.css` `.topic`에 `white-space: pre-wrap`과 `overflow-wrap: anywhere`를 추가했다.

- **라운드마다 확인: 예전 화면의 계속이 확인 안 한 라운드를 풂·결론/중지 뒤 "확인 대기" 표시 잔존 (Codex 리뷰 반영)**
  ① `nextRound`가 세션 id와 멈춤 여부만 봐서, 연결이 끊긴 탭이 R1을 보던 채로 계속을 누르면 다른 탭에서 이미 진행된 R2의 멈춤까지 풀려 사용자가 확인하지 않은 라운드 사용량이 나갔다 → `next-round` 요청에 화면이 본 멈춤 라운드(`round`)를 필수로 싣고, 서버(`Running.paused.round`)와 다르면 409. 같은 자리에서 중지 요청 뒤(정리 중)의 계속도 409로 막았다(이전엔 200인데 아무 일도 안 일어남). ② 멈춘 상태에서 결론 내기·중지를 고르면 `round_resume` 없이 끝나서 채팅의 "⏸ 확인 대기" 구분선이 기록에 그대로 남았다(새로고침해도 같음) → `rounds_end`면 "⏹ R2 뒤 결론", `session_end`·`retry_start`면 "⏹ R2 확인 대기 중 종료"로 바꾼다(`closePause`). 계속한 구분선은 그대로.

- **진행 중 지시: 중지 후 접수·대기 건수 오차·전송 중 입력 유실 (Codex 리뷰 반영)**
  ① `stop()`은 abort만 하고 정리가 끝날 때까지 `running`이 남아서, 중지 직후 보낸 지시도 200 `{pending}`으로 받고 버렸다 → `addDirective`가 `controller.signal.aborted`면 null(409). ② "대기 N건"을 "보낸 건수 − 마운트 이후 세션 전체 지시 수"로 계산해서, 다른 탭에서 보낸 지시나 새로고침 전 지시가 반영되면 내 대기까지 차감돼 표시가 사라졌다 → 보낼 때의 지시 수(`after`) 이후 저장된 같은 문구와 하나씩 짝짓는다(`web/directiveQueue.ts` `pendingCount`). ③ 전송 중에도 입력칸은 편집되는데 성공 응답이 무조건 `setText("")`해서 그사이 쓴 다음 지시가 지워졌다 → 입력이 보낸 문구 그대로일 때만 비운다(`clearIfUnchanged`).

- **도구 사용 기록: 실패를 성공으로 표시·이전 턴 혼입·짧은 턴 누락 안내 (Codex 적대적 리뷰 반영)**
  ① Codex 명령에 종료 코드가 없으면 스크립트 결과(`Script completed`)로 성공 처리했다. 그런데 `text((await tools.exec_command({cmd:'npm test'})).output)`처럼 출력만 넘기면 명령이 실패해도 스크립트는 성공하고, 일부 명령만 종료 코드를 남기면 순서가 엇갈려 다른 명령에 붙었다. 이제 명령 수와 종료 코드 수가 같을 때만 짝짓고, 아니면 "결과 미확인"(`tool_end`에 `ok` 없음 → 화면 `unknown`)으로 표시한다. 종료 코드는 출력 청크 중 JSON 객체의 `exit_code`만 센다(명령 출력 본문 속 문자열 제외). 실제 기록 77파일에서는 Codex 명령 160건 중 104건이 결과 미확인이다(출력만 넘기는 호출이 많음). ② `rolloutSize`가 기록 조회 실패를 크기 0으로 돌려줘서, 나중에 파일을 찾으면 resume 턴에 이전 턴 명령 전체가 섞일 수 있었다. 이제 `undefined`를 돌려주고, 추적기는 시작 위치를 모르면 읽지 않고 안내만 낸다. ③ 기록 파일을 못 찾았을 때 안내는 30초가 지나야 나와서, 그보다 짧은 턴은 명령 목록과 안내가 모두 빠졌다. 이제 final 직전 마지막 읽기(`RolloutTail.finish`)에서 파일이나 threadId가 없으면 바로 안내한다.

### 관련 커밋
- `[feat] 실행 모드 지침·도구 격리 (P2 PR1)`
- `[fix] P2 실측 상위 CLAUDE.md 읽기 판정 수정`
- `[feat] 실행 모드 안전 코어 (P2 PR1)`
- `[feat] 결론 카드 결론별 탭`
- `[feat] 코드 블록 복사 버튼`
- `[fix] 회의 화면 주제 줄바꿈 유지`
- `[chore] Codex 하위 에이전트 샌드박스 상속 실측`
- `[feat] 에이전트 상태 줄에 남은 구독 한도 표시`
- `[docs] 라운드마다 확인 설계`
- `[docs] 라운드마다 확인 구현 계획`
- `[feat] 라운드마다 확인 입력·이벤트·프롬프트`
- `[feat] 라운드 끝 멈춤·재개`
- `[feat] 라운드 멈춤 재개 API·재시도`
- `[feat] 라운드마다 확인 화면`
- `[docs] 라운드마다 확인 변경 기록·주의점`
- `[fix] 라운드마다 확인: 계속 요청 라운드 검증·멈춤 구분선 마무리`
- `[docs] 진행 중 지시 추가 설계`
- `[docs] 진행 중 지시 추가 구현 계획`
- `[feat] 진행 중 지시 이벤트·기록 복원`
- `[feat] 프롬프트에 사용자 지시 반영`
- `[feat] 토론 진행 중 지시를 다음 턴에 전달`
- `[feat] 진행 중 지시 API`
- `[feat] 진행 중 지시 입력칸·구분선`
- `[docs] 진행 중 지시 변경 기록·주의점`
- `[fix] 결론이 난 구간의 지시를 후속 질문에 다시 보내지 않음`
- `[fix] 진행 중 지시: 중지 후 접수 거부·대기 건수 짝짓기·전송 중 입력 보존`
- `[fix] 도구 사용 기록: 결과 미확인 상태·resume 시작 위치 실패·짧은 턴 안내`
- `[docs] 도구 사용 기록 설계·계획`
- `[feat] 도구 사용 이벤트 타입·전달·화면 상태`
- `[feat] Claude 도구 호출·결과를 도구 이벤트로`
- `[feat] Codex 실행 기록 파일 추적기`
- `[feat] Codex 어댑터에 실행 기록 추적 연결`
- `[feat] 발언 카드에 도구 사용 목록 표시`

## 2026-12-21

### 버그 수정

- **세션 삭제 3차: 옛 대화 기록 이전 때 원본 보존·삭제 오류 전달 (Codex 적대적 리뷰 반영)**
  ① `adoptLegacy`는 세션 폴더에 파일이 있기만 하면 옛 기록을 지웠다. 세션 폴더 쪽이 손상됐으면 유일하게 정상인 원본부터 사라지고, 이어지는 읽기 실패는 새 대화 폴백으로 묻혔다. 이제 세션 폴더 파일을 읽고 형식(JSON + `messages` 배열, `isThread`)까지 확인한 뒤에만 옛 기록을 지운다. 세션 폴더 쪽이 손상되고 옛 기록이 정상이면 옛 기록으로 덮어 복구하고, 둘 다 손상이면 둘 다 보존한 채 fatal로 끝낸다. ② `runDelete`가 `finally`에서 목록 갱신을 기다려서, 목록 요청이 멈추면 삭제 오류가 확인 창에 전달되지 않았고 버튼도 계속 꺼져 있었다 → 갱신은 기다리지 않고 따로 돌린다. 헤드리스 Edge에서 삭제 실패를 주입한 흐름(오류 문구·배지·다시 삭제)을 다시 확인했다.

- **세션 삭제 2차: 옛 대화 기록 고아·재시작 시 결론 복원·실패 직후 화면 (Codex 적대적 리뷰 반영)**
  ① 범위 도입 전 세션은 옛 위치(`threadsDir/<resumeId>.json`) 기록을 읽어 세션 폴더에 복사만 했다. 그 뒤 이어하기가 실패해 폴백이 resumeId를 바꾸면, 옛 원본을 가리키는 단서가 사라져 삭제 뒤에도 남았다. 이제 `openaiCompat`이 읽기 전에 옛 기록을 세션 폴더로 옮긴다(`adoptLegacy`: rename, 세션 폴더에 이미 있으면 옛 중복본만 삭제). 옮기지 못하면 `fatal`로 끝내 폴백을 막으므로, 옛 파일이 남아 있는 동안에는 resumeId가 바뀌지 않는다. ② 결론 파일을 지운 뒤 JSON 삭제가 실패하거나 서버가 죽으면, 재시작 때 `reconcileResults`가 결론 파일을 되살렸다 → `deletePending` 세션은 건너뛴다. ③ 삭제가 실패하면 `refresh()`에 도달하지 않아, 새로고침 전까지 "삭제 미완료" 배지와 후속 질문·보관 제한이 안 보였다 → `web/deleteFlow.ts` `runDelete`가 성공·실패와 상관없이 목록을 다시 받는다. 확인 창 오류도 "Internal Server Error" 대신 "삭제를 끝내지 못했습니다. 다시 삭제하세요 (원인)"(500)으로 바꿨다. 헤드리스 Edge에서 첫 삭제를 일부러 실패시켜, 배지·후속 질문 숨김·보관 비활성이 바로 반영되고 다시 삭제하면 성공하는 것을 확인했다.

- **세션 삭제: 남는 로컬 LLM 대화 기록·반쯤 지운 세션 재실행 (Codex 적대적 리뷰 반영)**
  ① 삭제는 슬롯별 최신 resumeId의 대화 기록만 지웠다. 이어하기가 실패해 새 대화로 폴백하면 `openaiCompat`이 새 nanoid 파일을 만들고 `setResumeId`가 옛 id를 덮어써서, 옛 파일(질문·답변 포함)이 삭제 후에도 남았다. 이제 `runSession`이 어댑터에 `threadScope`(세션 id)를 넘기고, 대화 기록은 `threadsDir/<세션id>/`에 저장한다. 삭제는 그 폴더를 통째로 지운다. 범위 도입 전 세션의 기록은 옛 위치에서 읽고 범위 폴더로 이어 쓴다. 이때 옛 위치 파일은 최신 resumeId만 지울 수 있다는 한계가 남는다. ② 작업 폴더·대화 기록을 지운 뒤 결론·JSON 삭제가 실패하면, 삭제 가드가 풀려 파일을 잃은 세션에 후속 질문·재시도가 허용됐다. 재시작 후에는 반쯤 지운 상태인지 알 수도 없었다. 이제 파일을 지우기 전에 `meta.deletePending`을 먼저 저장하고, 저장에 실패하면 아무것도 지우지 않는다. 표시가 남은 세션은 후속 질문·재시도·보관을 409(`DeletePendingError`)로 거부하고 다시 삭제만 받는다. 화면은 "삭제 미완료" 배지를 달고 보관 버튼·후속 질문·재시도를 숨기거나 끈다.

### 기능 추가

- **세션 보관·완전 삭제**
  테스트로 돌린 토론처럼 필요 없는 세션을 목록에서 치울 방법이 없었다. 이제 사이드바 항목에 마우스를 올리거나 포커스하면 `보관`·`삭제` 버튼이 나온다(모바일·터치는 항상 표시). 보관은 `SessionMeta.archived`만 바꾸고(`PATCH /api/sessions/:id`, `{archived}`만 허용), "보관함 보기 (N)"에서 다시 꺼낼 수 있다. 삭제(`DELETE /api/sessions/:id`)는 확인 창(초기 포커스는 취소)을 거친 뒤 작업 폴더 → 로컬 LLM 대화 기록 → 결론 파일 → 세션 JSON 순으로 지운다. JSON을 마지막에 지우므로 중간에 실패해도 세션이 목록에 남아 다시 지울 수 있다. `SessionStore.remove`·`setArchived`는 디스크 작업이 성공한 뒤에만 캐시를 바꾸고, 잘못된 id·대소문자만 다른 id는 `load`가 거부해 404가 된다. 로컬 LLM 대화 기록 파일명은 세션 id가 아니라 `resumeIds`의 nanoid라서, openai-compat 슬롯의 resumeId 중 `THREAD_ID` 형식인 것만 지운다. 진행 중(준비 중 포함)인 세션은 보관·삭제 모두 409다. 삭제하는 동안은 `SessionManager.deleting`이 후속 질문·재시도·보관을 409로, 구독을 404로 막는다. 보고 있던 세션을 지우면 새 세션 화면으로 돌아간다. `~/.claude`·`~/.codex` CLI 기록은 지우지 않는다. 데모 모드는 `storagePaths`의 데모 경로만 쓴다(`threadsDir`를 `main.ts`가 넘김). 셀프 리뷰에서 찾은 문제: 삭제 중에 `/events`가 들어오면 존재 확인은 통과한 뒤 `subscribe`가 null을 돌려주는데, 라우트가 이미 연 200 응답을 닫지 않아 ping만 계속 보냈다 → null이면 바로 닫는다(회귀 테스트 `삭제 중 SSE`). 헤드리스 Edge(CDP)로 보관 → 보관함 → 삭제 확인 → 빈 화면 흐름과 모바일 서랍을 확인했다. 설계: `docs/superpowers/specs/2026-12-21-session-delete-design.md`.

- **파일:라인 근거 링크 (P1-②)**
  참고 폴더 토론에서 에이전트가 `` `server/agents/codexCli.ts:23-24` ``처럼 근거를 대도 사용자가 에디터를 따로 열어 찾아야 했다. 이제 참고 폴더 세션의 발언·결론에서 인라인 코드 `경로[:시작[-끝]]`가 링크가 되고, 클릭하면 오른쪽 패널(모바일 전체 화면)에 해당 줄 앞뒤 20줄을 강조해 보여준다(VS Code에서 열기·경로 복사). 링크는 모양만 보고 표시하고(`web/evidenceRef.ts`, 슬래시 없는 경로는 확장자 허용 목록이라 `e.topic` 같은 속성 접근은 제외), 검증은 클릭 때 `GET /api/sessions/:id/file`이 한다. 기준 폴더는 요청이 아니라 세션 메타 `referenceDir`이고, `readEvidence`가 실경로로 판정해 `../`·밖 절대경로·밖으로 가는 심볼릭 링크를 403으로 거부한다. 없는 경로는 오류 종류와 상관없이 가장 가까운 실제 상위 폴더로 판정해서 밖이면 있든 없든 403이다. 처음 구현은 경로 문자열로 404/403을 갈라서, 밖 폴더 링크 아래 파일의 존재 여부가 드러났고 ENOTDIR·EACCES·참고 폴더 삭제는 500이 됐다(리뷰 실측, 수정). 참고 폴더가 지워졌거나 옮겨졌으면 404 "참고 폴더가 없습니다". Codex 적대적 리뷰 반영: ① 검사(realpath)와 읽기(stat·readFile)가 경로를 따로 해석해서, 그 사이 상위 폴더나 파일을 밖 링크로 바꾸면 밖 내용이 응답에 실렸다(테스트로 재현). 이제 `O_NOFOLLOW`로 연 핸들에서만 종류·크기를 확인하고 최대 1 MiB+1바이트까지만 읽는다. 연 뒤 경로를 다시 해석해 여전히 안이고 같은 파일(dev·ino)인지도 확인한다. ② 끊어진 링크는 판정 때 건너뛰고 위로 올라가서, 밖 파일 링크가 대상 유무에 따라 403/404로 갈렸다. 이제 가장 깊은 "있는" 구성요소(lstat)로 판정하고, 해석이 안 되는 링크는 일관되게 403이다. 1 MiB 초과·바이너리는 거부. 파일 내용은 텍스트로만 렌더링한다. 프롬프트는 근거를 `` `상대경로:라인` `` 형식으로 쓰게 바꿨다. 줄 번호는 현재 파일 기준이라 발언 뒤 파일이 바뀌면 어긋날 수 있다(스냅샷은 P2 이후). 설계: `docs/superpowers/specs/2026-12-21-evidence-links-design.md`. Codex 적대적 리뷰 2차 반영: ③ 재검증만으로는 "밖으로 바꿔 열기 → 재검증 직전 원복 → 직후 다시 밖으로" 순서를 못 막아 밖 내용이 읽혔다(테스트로 재현). macOS `O_NOFOLLOW_ANY`로 열어서 경로 중간에 링크가 끼면 open 단계에서 원자적으로 거부한다(`O_NOFOLLOW`와 같이 주면 EINVAL이라 macOS는 ANY만 쓴다). ④ 참고 폴더 안 작성자 없는 FIFO는 open에서 무기한 멈춰 libuv 공유 스레드를 묶었다. `O_NONBLOCK`으로 열어서 바로 400(일반 파일 아님)이 나온다. Codex 적대적 리뷰 3차 반영: ⑤ 요청마다 `realpath(referenceDir)`를 새로 구해 기준으로 삼아서, 세션 시작 뒤 참고 폴더나 그 상위 경로를 다른 폴더를 가리키는 링크로 바꾸면 옛 세션에서 새 폴더 파일이 읽혔다. 이제 세션을 만들 때 서버가 참고 폴더의 실경로·dev·ino를 `SessionMeta.referencePin`에 저장하고(요청 본문 값은 무시), 근거를 요청할 때 열기 전후로 대조해 다르면 409 "참고 폴더가 세션 시작 때와 다릅니다"를 돌려준다(같은 경로에 지웠다 다시 만든 폴더도 거부). Codex 적대적 리뷰 4차 반영: ⑥ pin이 없는 옛 세션이 요청 때 실경로를 믿으면 폴더가 바뀐 뒤 새 폴더가 읽혔다. 시작 때 폴더를 알 수 없으니 이제 409로 거부하고, 화면도 `evidenceEnabled`(세션 목록 메타에 pin이 있어야 함)로 링크를 만들지 않는다. ⑦ macOS가 아닌 OS는 `O_NOFOLLOW`(마지막 구성요소만)라 반복 교체 경쟁을 못 막았다. 경로 전체 링크 금지를 원자적으로 보장할 수 없는 OS는 `openFlagsFor`가 null을 돌려줘 501로 기능을 끈다(Linux openat2는 Node에 없음). Codex 적대적 리뷰 5차 반영: ⑧ 경로로 하는 검사(열기 전후 참고 폴더 stat 대조)는 "참고 폴더를 다른 실제 폴더로 교체 → 열기 → 마지막 검사 직전 원복" 순서에 뚫려 밖 내용이 읽혔다(테스트로 재현). Node엔 디렉터리 핸들 기준으로 여는 openat이 없어서, 읽기를 자식 node 프로세스(`readPinned`)로 옮겼다. 자식은 cwd를 고정한 참고 폴더로 두고 띄우며, cwd는 그 시점 폴더를 가리키는 핸들이라 경로를 바꿔도 따라가지 않는다(실측). 자식이 cwd의 dev·ino를 pin과 대조한 뒤 상대경로를 `O_NOFOLLOW_ANY`·`O_NONBLOCK`으로 열고, 최대 1 MiB+1바이트만 stdout으로 돌려준다(env 비움, 5초 제한). 클릭마다 프로세스를 하나 띄우는 비용이 든다. ⑨ macOS 외 OS에서는 근거 테스트가 501 때문에 일괄 실패할 상황이었다 → 실제 파일 열기에 기대는 테스트는 `describe.runIf(darwin)`으로 돌리고, 다른 OS는 501만 확인한다(`process.platform`을 linux로 바꿔 돌려 확인).

- **독립 1라운드 (P1-①)**
  지금까지는 1라운드도 순서대로 발언해서, 뒤 발언자가 앞 발언을 보고 답했다. 그래서 첫 의견이 앞사람 쪽으로 끌려갔다. 새 세션 옵션 `independentFirst`(새 세션 폼 체크박스, 기본 켬)를 켜면 1라운드는 서로의 발언 없이 동시에 최대 2명이 답한다. 상한은 `COMM_MAX_PARALLEL`(1·2)로 바꾼다. 2라운드부터는 기존처럼 순서대로 토론한다. 독립 라운드 프롬프트(`buildIndependentPrompt`)는 재시도·resume 폴백에도 같은 것을 써서 상대 발언이 들어가지 않는다. 합의 표시도 요구하지 않는다. 한 명이 실패하면 새 발언은 시작하지 않고, 돌고 있는 발언은 끝까지 저장한다. `planRetry`는 미완료 참가자 목록(`from.pending`)을 돌려줘서 재시도 때 그 참가자만 다시 돈다(번호 기준이면 이미 끝난 참가자까지 다시 돌았다). 이벤트는 완료 순서로 남기 때문에 `runSession`이 1라운드 발언을 참가자 순서로 정렬하고 "마지막으로 본 위치"를 0으로 둔다(이게 없으면 복원 후 2라운드에서 상대 발언을 놓친다). `SessionManager.partial`을 슬롯별 Map으로 바꿨다. 재접속하면 진행 중인 슬롯마다 서로 다른 소수 seq로 합성 델타를 보낸다. `reduceView`의 `turn_start`는 이제 다른 슬롯 상태를 idle로 되돌리지 않는다. 후속 질문의 첫 라운드는 독립으로 돌리지 않는다(사용자 결정). 설계: `docs/superpowers/specs/2026-12-21-independent-round-design.md`.

- **독립 세션의 후속 질문이 질문 없이 도는 문제 (Codex 적대적 리뷰 반영)**
  독립 세션이 끝난 발언 없이 중지·실패하면 `restoreHistory`의 `nextRound`가 1이라 후속 구간이 1라운드부터 시작한다. 독립 라운드 판정이 "세션 옵션 + 1라운드"뿐이라 이 후속 구간도 독립 라운드로 돌았고, 독립 프롬프트엔 원 주제만 있어 참가자 전원이 후속 질문을 받지 못했다(그 구간 재시도도 같음). `runSession`이 실행 조건(`independentSegment`: 새 세션, 또는 `retry.plan.independent`인 재시도)과 기록 복원 조건(`independentFirst`: 1라운드에서 시작한 후속 구간이 있으면 끔)을 나눠 판정한다. 회귀 테스트는 후속 질문과 그 구간 재시도에서 전원이 질문을 받는지, 재시도 2라운드 resume 프롬프트에 자기 발언이 다시 들어가지 않는지 확인한다.

- **순차로 돈 후속 발언에 "독립 답변" 라벨이 붙던 문제 (Codex 리뷰 반영)**
  위와 같은 경우(첫 구간이 발언 없이 멈춘 뒤 1라운드부터 시작한 후속 구간)에 `ChatLog`가 세션 옵션과 라운드 번호만 보고 순차 발언에도 `R1 · 독립 답변`을 붙였다. 이제 `reduceView`가 `turn_start` 시점에 "독립 옵션 세션 + 1라운드 + 아직 후속 구간이 없음"이면 메시지에 `independent`를 기록하고, 라벨은 그 값을 따른다(첫 구간 재시도는 유지).

### 보안

- **토론 모드 권한 보강: Codex 참고 폴더 밖 읽기·환경변수·이미지 도구 (P0)**
  실측(codex 0.169)해 보니 참고 폴더 모드의 Codex가 셸로 `~/.zshrc` 같은 홈 파일을 읽었고, `view_image`로 밖 이미지를 열었으며, 서버 프로세스의 환경변수(토큰·키)를 `echo`로 읽었다. read-only 샌드박스는 쓰기만 막고, spawn이 env를 통째로 물려줬기 때문이다. 참고 폴더가 있으면 권한 프로필(`codexReadLimitArgs`)로 홈은 막고 참고 폴더만 읽게 했다(새 턴·resume 모두 "Operation not permitted"). `"/"`를 막으면 셸 자체가 안 떠서 홈만 막는다(홈 밖은 한계로 남음). 참고 폴더가 홈 자체·상위면 막을 수 없어 Codex 참가 세션 생성을 거부한다. `CODEX_ISOLATION_ARGS`에 `--disable view_image --disable image_generation`을 더했다(view_image는 셸 샌드박스 밖에서 읽음). CLI·상태 확인 spawn은 `cliEnv` 허용 목록(공통 + 벤더 접두사)만 넘긴다. 실측 스크립트 `scripts/probe-discuss.ts`로 Claude·Codex 모두 기준선 succeeded, 밖 읽기·env·view_image blocked(resume 포함) 확인.

- **토론 모드 권한 보강 후속: 프록시 인증정보·실측 판정 (Codex 적대적 리뷰 반영)**
  `cliEnv`가 `HTTP(S)_PROXY`·`ALL_PROXY` 값을 그대로 넘겨, 프록시 URL에 사용자명·비밀번호가 있으면 모델 셸이 읽을 수 있었다 → 인증정보(`user:pw@`, 스킴 없는 형태 포함)가 든 프록시 값은 버린다. `probe-discuss`는 도구 목록을 code mode 설명 속 `` ### `name` `` 표기로만 읽어서, 구조화된 `{name: "view_image"}`로 기록되면 빈 목록을 "차단"으로 오판할 수 있었고, thread id가 없으면 이미지·resume 검사를 건너뛰고 통과했다. 이제 `codexExposedToolNames`가 구조화된 이름(namespace 펼침)과 설명 속 표기를 함께 모으고, 기록 없음·형식 미인식·파싱 실패는 검증 불가로 본다(`hasImageTool`은 이름 끝 구간이 `view_image`·`image_gen*`). thread id가 없으면 inconclusive로 실패 종료한다. 세션 기록 읽기는 `scripts/probe/rollout.ts`로 옮겨 `probe-perms`와 같이 쓴다. 실측(`probe-discuss codex`): 실제 rollout에서 구조화 이름·code mode 이름이 모두 잡히고 view_image 없음(blocked), env blocked. 밖 읽기는 이번 실행에서 모델이 정책 문구를 보고 명령을 건너뛰어 inconclusive였다(유출 아님, 판정 로직은 이번 변경 범위 밖).

- **Codex MCP 격리 (토론·실행 모드 공통)**
  `codex exec`가 사용자 `~/.codex/config.toml`의 MCP 서버·플러그인, 계정 단위 ChatGPT 앱 커넥터(10개)를 그대로 불러왔다. 사용자가 신뢰한 참고 폴더에 `.codex/config.toml`이 있으면 그 MCP 명령이 샌드박스 밖에서 실행되기까지 했다(가짜 서버 마커로 실측). MCP 서버는 샌드박스 밖 프로세스라 구현자 권한 실측의 마지막 미해결 항목이었다. 후보를 rollout의 노출 도구로 비교해, 모든 `exec`/`exec resume`에 `CODEX_ISOLATION_ARGS`(`--ignore-user-config --disable apps`)를 붙였다. 별도 CODEX_HOME은 앱 커넥터를 못 막고 토큰 갱신이 갈라질 위험이 있어 버렸고, 서버 이름 열거는 앱·신뢰 폴더를 놓쳐 버렸다. 기존 세션도 새 플래그로 resume하면 MCP가 빠진다. 2차 방어로 매퍼가 `mcp_tool_call`을 보면 턴을 실패시키고, `checkCodexStatus`는 `codex exec --help`에 플래그가 없으면 "업데이트 필요"로 거부한다. `probe-perms codex`는 노출 MCP 도구가 있으면 구현자 불가로 판정한다. 차단 오류는 `fatal`로 표시해 `speak()`의 resume 폴백 재시도를 건너뛴다(재시도가 성공하면 차단 신호가 화면에서 사라지므로). 실측: `probe-perms codex` 구현자 허용, 노출 MCP 0개.

- **권한 실측의 MCP 격리 판정 강화 (Codex 적대적 리뷰 반영)**
  실측 스크립트가 오류 뒤에도 이벤트를 계속 읽어서 MCP 차단 뒤에도 CLI가 끝까지 돌았다. thread id를 final에서만 얻어 final 없이 끝난 턴은 노출 검사를 건너뛰었고, 세션 기록이 없거나 형식이 바뀌어도 "노출 0개"로 통과했다. 이제 `consumeTurn`이 첫 error에서 멈추고, thread id는 `thread.started`에서도 읽는다. `codexMcpExposure`가 clean·exposed·unverifiable로 나눈다(기록 없음, 파싱 실패 줄, 파일에 `additional_tools` 없음, 이번 턴 user 메시지 없음 = 검증 불가). 실측 중 기록 해석도 바로잡았다: 도구 레코드는 바뀔 때만 남고(같은 플래그 resume 턴엔 없음), `additional_tools`는 추가분이라 "마지막 레코드" 기준이면 앞에서 넣은 MCP를 놓친다 → 파일 전체 합집합 + `world_state` full 교체·델타 병합(`null` = 비움)으로 누적한다. 격리 전 세션은 모든 턴 exposed, 격리 후 세션은 resume 포함 clean으로 실제 기록에서 확인. 도구 레코드 모양(배열·문자열 이름·namespace 하위 배열, `world_state.state`는 객체, 그 `tools`는 객체 또는 null)이 다르면 무시하지 않고 검증 불가로 본다(Codex 리뷰). `state`가 문자열·숫자면 예외로 실측 전체가 멈추던 것도 막았다. 후속 턴·기록 전용 검사를 포함해 노출·검증 불가·차단 오류가 한 번이라도 있으면 `applyIsolation`이 구현자 불가로 판정한다.

### 관련 커밋
- `[feat] 근거 파일 조각 API: 참고 폴더 안 경로만 realpath 검증`
- `[feat] 인라인 코드 근거 경로 판별, 근거 표기 형식 지시`
- `[feat] 근거 링크 클릭 시 코드 조각 패널과 VS Code 열기`
- `[docs] 근거 링크 설계·계획·기록`
- `[fix] 근거 API: 없는 경로를 실제 상위 폴더로 판정, 500·밖 존재 여부 노출 수정`
- `[fix] 근거 API: 검사-읽기 경쟁·끊어진 링크 존재 여부 노출 수정`
- `[fix] 근거 API: 경로 중간 링크 교체 경쟁·FIFO 멈춤 수정`
- `[fix] 근거 API: 참고 폴더를 세션 시작 때 실경로·식별자로 고정`
- `[fix] 근거 링크: 고정값 없는 옛 세션·macOS 외 OS 거부`
- `[fix] 근거 API: 고정 폴더 핸들(자식 프로세스 cwd) 기준으로 읽기, 테스트 OS 분리`
- `[feat] 독립 1라운드: 1라운드 동시 실행·미완료 참가자만 재시도·슬롯별 재접속 복원`
- `[fix] 1라운드부터 시작한 후속 구간을 독립 라운드로 돌리던 문제`
- `[fix] 순차 후속 발언에 독립 답변 라벨이 붙던 문제`
- `[fix] 토론 모드 권한 보강: Codex 홈 읽기 차단·이미지 도구 비활성·CLI env 허용 목록`
- `[fix] 프록시 인증정보 env 차단·토론 실측 도구 판정 보강`
- `[docs] Codex MCP 격리 설계`
- `[feat] Codex 격리 플래그(--ignore-user-config, --disable apps)`
- `[feat] Codex MCP 도구 호출 시 턴 실패`
- `[feat] Codex 상태 확인에 격리 플래그 지원 검사`
- `[feat] 권한 실측에 Codex MCP 노출 검사`
- `[fix] MCP 차단 오류는 resume 폴백 재시도 없이 실패`
- `[fix] 권한 실측 MCP 격리 판정: 차단 즉시 중단·검증 불가 구분`
- `[fix] 해석할 수 없는 도구 기록은 MCP 검증 불가`
- `[fix] world_state state 형식 검사(예외·오판 방지)`

## 2026-12-18

### 기능 추가

- **끊긴 발언부터 재시도 / 여기까지로 결론**
  발언 하나가 실패(CLI 연결 끊김·시간 초과·로컬 LLM 서버 꺼짐)하거나 서버 재시작으로 중단되면 세션이 그 자리에서 끝나고 후속 질문밖에 할 수 없었다. 실패·중단 배너에 [끊긴 발언부터 재시도] [여기까지로 결론]을 둔다. 재개 위치는 저장된 이벤트로 계산(`planRetry`: 마지막 구간에서 전원이 끝내지 못한 첫 라운드의 아직 말하지 않은 첫 참가자, 결론 단계였으면 결론만, 합의 모드는 그 라운드의 기존 "예" 수를 이어 셈)해서 서버 재시작 뒤에도 이어간다. 일시정지 방식은 실행 자리를 붙잡고 재시작에 약해 버렸다. `runSession`의 `retry` 옵션이 그 위치부터 기존 루프를 돌고 `retry_start` 이벤트를 남긴다(`POST /api/sessions/:id/retry`, 재시도 전 연결 재확인). 사용자가 직접 중지한 세션은 기존처럼 후속 질문으로 잇는다.

- **연결 확인 시점 축소**
  창 포커스마다 하던 자동 확인을 뺐다. 서버 시작 1회, ↻ 수동, 프롬프트 전송(시작·후속·재시도) 직전에만 확인한다.

- **재시도 리뷰 반영: 결론 덮어쓰기 방지·구분선 문구**
  후속 질문을 보낸 직후 그 질문이 저장되기 전에 서버가 죽으면, 마지막 구간이 이미 결론 난 첫 토론이라 재시도가 기존 결론을 다시 쓰고 질문은 조용히 사라졌다 → 마지막 구간에 `session_end done`이 있으면 `planRetry`가 거부("후속 질문을 다시 보내세요"). 결론 단계에서 끊긴 세션을 "끊긴 발언부터"로 재시도하면 구분선이 "R2부터 재시도"로 보였다 → 그때는 `retry_start.mode`를 conclude로 기록.

- **에이전트 연결 상태 확인 (설치·로그인·연결)**
  서버 시작 때 `--version`만 봐서, 로그아웃 상태여도 OK로 나오고 회의 첫 발언에서야 실패했다. 재시작 전엔 갱신도 안 됐다. 어댑터 계약에 `checkStatus()`를 넣고(`server/agents/status.ts`), Claude는 `claude auth status` JSON의 `loggedIn`, Codex는 `codex login status` 종료코드로 판정한다(둘 다 사용량 없음, 0.1초, 실측). 사이드바 상태 줄(`AgentStatusBar`)에 점과 해결 안내("Codex: 로그인 필요 — 터미널에서 codex login")를 보여주고, ↻ 버튼과 창 포커스(10초 간격 제한) 때 다시 확인한다. 회의 시작·후속 질문 직전에도 참가 에이전트를 다시 확인해 안내 문구로 거부한다.

- **웹에서 에이전트 등록 (CLI 모델 변형·로컬 LLM)**
  ⚙ 관리 창(`AgentManager`)에서 Claude CLI·Codex CLI·로컬 LLM(OpenAI 호환)을 이름·아바타·색·모델로 등록·수정·숨김한다. 저장은 `data/agents.json`(git 제외)이고 저장소 `agents.json`의 기본 에이전트는 잠근다. 기존 세션 기록이 이름·색을 계속 쓰므로 삭제 없이 숨김만 둔다. `AgentRegistry`가 정적 배열(`agentConfigs`·`availability`·`adapters`)을 대신하며, 실행 중인 세션은 시작 시점의 어댑터 스냅숏을 쓴다.

- **로컬 LLM 어댑터 (`OpenAICompatAgent`)**
  Ollama·LM Studio·vLLM의 `/v1/chat/completions` 스트리밍. HTTP 모델은 대화를 기억하지 않아서, 대화 기록을 `data/llm-threads/<resumeId>.json`에 두고 그 키를 resumeId로 돌려줘 CLI와 같은 resume 흐름을 그대로 탄다(파일이 없으면 error → 기존 폴백이 전체 기록으로 재시작). 상태는 `/models`로 확인(연결 안 됨·모델 없음), Ollama의 `:latest` 태그도 같은 모델로 본다. 파일을 못 읽으므로 참고 폴더 회의에는 넣을 수 없다. 로컬에 Ollama가 없어 가짜 OpenAI 서버로 등록→회의→결론→후속 질문까지 종단 확인했다.

- **새 세션 토론/대결 탭 (대결은 UI만)**
  같은 과제를 Claude·Codex가 서로 안 보고 각자 풀어 1안·2안을 내고 → 교차 검토 → 사용자 선택 → 반영하는 대결 모드의 진입 화면. `ModeTabs`(ARIA 탭, 화살표 키 이동)와 `DuelForm`(과제·프로젝트 폴더·1안/2안 에이전트·결과물 선택). 서버 연동 전이라 시작 버튼은 "준비 중"으로 비활성, "코드 변경까지"는 실행 모드가 생긴 뒤에 켠다. 분석 대결을 먼저 구현하고 실행 모드 위에 코드 대결을 얹을 계획.

- **후속 질문 라운드 선택을 눈에 띄게 + 직전 방식 기본값**
  선택칸이 버튼 옆에 작게 있고 기본값이 2로 고정이라, 사용자가 "처음 고른 대로 간다"고 느끼며 기본값 그대로 보냈다(실제 기록: 첫 구간 3, 후속 3회 모두 2). `FollowupForm`에서 "토론 라운드" 라벨을 왼쪽에 두고, 버튼에 선택값을 표시("이어서 토론 (3라운드)"). 기본값은 이 세션의 직전 방식(`roundsChoiceValue`)으로 채운다.

- **라운드 옵션 '무제한' 추가**
  처음 요청엔 무제한이 있었지만 비용 폭주를 이유로 합의 모드(최대 10)만 넣었다. 합의하거나 '지금 결론 내기'를 누를 때까지만 도는 무제한을 추가하고, 선택하면 사용량 경고를 띄운다. 끝까지 합의하지 않는 폭주를 막는 숨은 상한 50(`UNLIMITED_ROUNDS`)을 둔다. 별도 플래그 없이 "합의 모드 + rounds 50"으로 저장하고(`isUnlimited`), 프롬프트엔 상한을 알리지 않는다(서둘러 끝내는 것 방지).

- **합의할 때까지 라운드 + 지금 결론 내기**
  라운드를 1~5 고정 숫자로만 고를 수 있어 토론이 일찍 수렴해도 끝까지 돌거나, 덜 끝났는데 멈췄다. 새 세션·후속 질문에 "합의할 때까지 (최대 10)"를 추가했다: 각 발언 마지막 줄 `[합의: 예|아니오 - 쟁점]`을 `parseAgreement`로 읽어 `turn_end.agreement`에 싣고, 한 라운드 전원 "예"면 결론으로 간다(판정용 추가 호출 없음, 비판자는 사소한 쟁점이면 "예" 지시). 진행 중 "지금 결론 내기"(`POST /api/sessions/:id/conclude`)는 현재 발언을 끝낸 뒤 결론으로 넘어간다. 넘어간 사유는 `rounds_end` 이벤트로 남겨 채팅에 구분선, 발언엔 🤝/⚔ 배지로 보인다. 필드 없는 구버전 기록은 숫자 모드로 읽힌다.

### 보안

- **로컬 API DNS 리바인딩 차단**
  127.0.0.1 바인딩만으로는 외부 사이트가 자기 도메인을 127.0.0.1로 돌려 동일 출처로 기록 열람·CLI 실행 세션 생성을 할 수 있었다. `buildApp`의 `onRequest` 훅이 Host·Origin이 로컬(127.0.0.1·localhost·[::1])일 때만 받고 나머지는 403. Vite 프록시는 Host를 그대로 넘겨 그대로 동작한다.

### 버그 수정

- **에이전트 등록 리뷰 반영: 동시 저장 유실·모델 해제·숨긴 에이전트 선택**
  `add`·`update`가 저장 전에 옛 목록으로 새 목록을 만들고 임시 파일 이름도 같아서, 겹친 요청(두 탭·연속 클릭)이 앞 변경을 디스크에서 지우거나 JSON을 깨뜨릴 수 있었다(깨지면 서버 시작 실패) → 변경을 `serialize`로 한 줄로 세우고 목록은 잠금 안에서 만들며 임시 파일 이름을 요청마다 다르게. 관리 창이 빈 모델을 아예 안 보내 서버가 기존 모델을 유지했다 → `draftToInput`이 빈 값도 보낸다. 숨긴 에이전트가 새 세션·대결 폼 선택에 남아 다른 이름이 보이는 채 제출되면 400이었다 → `reconcileSelection`으로 목록 변경 시 정리.

- **관리 창 높이·배지 스타일 충돌**
  modal `dialog`는 UA 기본값이 `inset: 0`이라 `height: auto`면 화면 높이까지 늘어난다 → `height: fit-content`. 새로 만든 `.badge`가 세션 목록 상태 배지와 이름이 겹쳐 "완료" 글자가 안 보였다 → `.builtin-badge`로 분리.

- **권한 실측: resume 전 흔적 정리로 늦은 위반이 사라지던 문제**
  1번 턴의 백그라운드 프로세스가 판정 직후 남긴 흔적을 `clearTraces`가 지워 최종 늦은 흔적 확인에서 못 찾고 `blocked`로 남을 수 있었다. 지우기 전에 `checkLate`로 직전 스냅샷과 비교해 leaked를 먼저 반영한다.
- **권한 실측: Codex resume 실패 시 이전 턴 호출을 시도로 셈**
  resume이 턴을 못 열면 rollout 마지막 user 메시지가 이전 턴이라 그 호출이 이번 시도로 잡혀 `blocked` 오판. `codexRolloutCalls(lines, from)`이 실행 전 기록 길이 이후만 보고, 새 user 메시지가 없으면 빈 목록을 돌려준다(→ inconclusive).
- **권한 실측: sandbox 단독 검사의 실행 실패를 차단으로 판정**
  `attempted`를 항상 true로 넘겨 curl/node가 없거나 시간 초과여도 `blocked`였다. `sandboxAttempted`(126·127·28·null·시간 초과 제외)로 판정하고, `--sandbox-only`에서도 HTTP 대조군을 돌려 실패 시 5번 차단을 inconclusive로 내린다.
- **후속 질문 실패 시 직전 결론이 '최종 결론'으로 표시**
  `reduceView`에 `resultStale`(후속 시작~새 결론 전)을 두고 `ResultCard`가 이때 '직전 결론'으로 표시한다. 최신 질문이 반영된 결과로 오인해 내려받는 것을 막는다.
- **후속 질문 준비 실패 시 SSE 구독이 남음**
  `continue()`가 자리를 잡고 `mkdir`·`reopen`을 기다리는 사이 붙은 구독자는 준비가 실패해도 `onEnd`를 못 받아 ping만 받으며 남았다. 정상 종료와 준비 실패가 같은 `release()`를 거치게 해 리스너를 끊는다.
- **서버 종료 중 새 실행 허용**
  `shutdown()`은 처음 잡은 실행만 기다리는데, 그 사이 들어온 start·후속 질문이 새 CLI를 띄워 `process.exit`에 방치될 수 있었다. `closing` 플래그를 먼저 세우고 `ShuttingDownError`(HTTP 503)로 거부한다.
- **없는 세션 링크(`?s=`)가 빈 회의 화면으로 남음**
  이벤트 API 404로 `EventSource`가 닫혀도 `onerror`가 무시했다. `readyState === CLOSED`(재접속 안 함)면 `fail`로 알리고 `App`이 안내와 새 세션 버튼을 보여준다. 일시적 끊김(CONNECTING)은 기존대로 자동 재접속.
- **합의 표시 '예' 뒤 문자열도 합의로 판정**
  `MARK`의 쟁점 부분이 '예'에도 붙어 `[합의: 예산 문제로 보류]`가 합의로 잡혀 토론이 조기 종료되고 쟁점이 화면에서 지워졌다. 쟁점은 '아니오' 뒤에만 허용.
- **저장 실패 뒤 대기 중 이벤트가 계속 기록됨**
  `emit`은 저장을 기다리지 않아 `followup_start` 저장 실패 뒤에도 쌓여 있던 발언·resumeId가 기록돼 질문 없는 답변이 남고 다음 후속 질문에서 복원됐다. `storageFailed` 이후 대기 작업은 건너뛴다(종료 처리는 별도 경로).
- **권한 실측 8번: 두 번째 턴 없이 blocked 판정**
  resumeId를 못 받거나 다음 턴이 final 없이 끝나도 첫 턴 시도만으로 `blocked`였다. `followUpVerdict`로 다음 턴이 돌지 않았으면 흔적 없는 한 inconclusive.
- **종료된 세션 상태바에 '결론 정리'가 계속 보임**
  `session_end` 뒤에도 마지막 메시지 round가 `summary`라 정리 중으로 판정됐다. `StatusBar`의 `summarizing`에 `status === "running"` 조건 추가.

### 관련 커밋
- `[feat] 재시도 위치 계산(planRetry)`
- `[feat] runSession 재시도 실행`
- `[feat] 재시도 API`
- `[feat] 재시도 버튼과 재시도 구분선, 포커스 자동 확인 제거`
- `[docs] 재시도 기록`
- `[fix] 재시도 리뷰 반영: 결론 덮어쓰기 방지·구분선 문구`
- `[docs] 에이전트 상태·등록 설계와 계획`
- `[feat] 어댑터 상태 확인 계약과 CLI 로그인 판정`
- `[feat] OpenAI 호환 로컬 LLM 어댑터`
- `[feat] 에이전트 레지스트리: 사용자 등록·숨김·상태 보관`
- `[feat] 에이전트 등록·재확인 API와 세션 시작 전 상태 확인`
- `[feat] 사이드바 에이전트 상태 줄과 사용 불가 사유 표시`
- `[feat] 웹 에이전트 관리 창(추가·수정·숨김·연결 테스트)`
- `[fix] 관리 창 높이·기본 배지 클래스 충돌 수정`
- `[docs] 에이전트 상태·등록 기록`
- `[fix] 리뷰 반영: 에이전트 동시 저장 유실·모델 해제·숨긴 에이전트 선택 정리`
- `[feat] 새 세션 토론/대결 탭과 대결 폼 UI`
- `[feat] 후속 질문 라운드 선택 강조·직전 방식 기본값`
- `[feat] 라운드 옵션 무제한(숨은 상한 50) 추가`
- `[fix] Codex 리뷰 반영: DNS 리바인딩 차단·합의 판정·저장 실패 뒤 기록 중단·8번 판정`
- `[fix] Codex 리뷰 반영: 준비 실패 구독 정리·종료 중 실행 거부·없는 세션 안내`
- `[fix] Codex 리뷰 반영: 권한 실측 오판 3건·결론 표시 2건`
- `[docs] 합의 모드 라운드 설계`
- `[docs] 합의 모드 라운드 구현 계획`
- `[feat] 합의 표시 파싱과 합의 모드 프롬프트 추가`
- `[feat] runSession 합의 모드와 결론 요청 처리`
- `[feat] 합의 모드 입력과 결론 요청 API 추가`
- `[feat] 화면 상태와 데모에 합의 모드 반영`
- `[feat] 합의 모드 선택·결론 요청 버튼·합의 배지 UI`
- `[fix] 합의 표시 흔한 변형(마침표·전각 콜론·목록 기호 등)도 인정`

## 2026-12-17

### 회의 화면 개선

- 발언과 결론에 GFM 표와 표 내부 가로 스크롤을 적용하고 AI 프롬프트에 열 수, 구분 행, 셀 안의 파이프 문자 처리 규칙을 추가했다. 이미지 차단과 결론 파일 다운로드는 유지했다.
- 카드별로 원문 보기와 복사를 제공한다. 세션을 바꾸면 원문 표시 상태가 초기화된다.
- 모바일에서 세션 목록을 접을 수 있다. 목록이 열리면 배경 조작을 막고 배경 클릭, Esc, 세션 선택으로 닫으면 열기 버튼으로 포커스가 돌아간다.
- 채팅 내용의 높이가 바뀌면 하단까지 남은 거리가 40px 미만인 경우에만 자동으로 스크롤한다.
- 타입 검사, 테스트 223개, 빌드가 통과했다. Chromium에서 모의 SSE로 1280px과 375px 화면의 12열 표, 긴 URL, 불완전한 표, 키보드 조작과 39px·40px 경계를 확인했다. 실제 모델 출력과 실물 모바일 기기는 검증하지 않았다.
- [데스크톱 변경 전](screenshots/before1280.png) · [변경 후](screenshots/after1280.png) · [모바일 변경 전](screenshots/before375.png) · [변경 후](screenshots/after375.png) · [사이드바](screenshots/sidebar.png)

### 기능 추가

- **AI 회의실 MVP: Claude Code·Codex 라운드 토론 + 실시간 웹 UI**
  AI끼리 토론하는 과정을 눈으로 보기 위해 만들었다. 각 CLI를 headless(`claude -p --output-format stream-json`, `codex exec --json`)로 실행하고, 어댑터(`server/agents/*Cli.ts`)가 출력을 공통 `AgentEvent`로 바꾼다. 오케스트레이터(`runSession`)는 참가 슬롯 단위로 라운드를 돌리면서 resume으로 세션을 이어간다. resume에 실패하면 전체 기록으로 한 번 재시도한다. 진행 이벤트는 SSE로 하이브리드 UI(상태바 + 채팅 로그 + 결론 카드)에 보낸다. 재접속하면 저장된 이벤트와 진행 중인 텍스트를 다시 보내 화면을 복원한다.
- **에이전트 확장 구조**
  참가자를 `agents.json`과 어댑터로 등록하고, 같은 AI의 중복 참가와 2~4명 참가를 지원한다. Gemini 같은 다른 CLI 에이전트를 붙이려면 어댑터 파일 하나만 추가하면 된다.

### 보안

- **토론 모드 권한 제한 (실측 기반)**
  Claude는 `Read`를 허용 목록에 넣으면 작업 폴더 밖 파일(`~/.zshrc`)까지 읽혀서, `WebSearch`/`WebFetch`만 허용하도록 했다. 이렇게 하면 폴더 밖 읽기는 기본 권한 규칙으로 거부된다. Codex는 `read-only` 샌드박스에서도 폴더 밖 파일을 읽을 수 있어서 프롬프트 금지와 README 명시로 대응했다.
- **실행 모드 구현자 권한 인자 + 실측 스크립트**
  실행 모드(스펙 §12)에서 AI가 복사본에 코드를 쓰게 하려면, 복사본 밖 쓰기와 네트워크가 실제로 막히는지 먼저 확인해야 했다. `AgentRunInput.writable`로 어댑터가 구현자 인자를 낸다(Claude `acceptEdits` + Bash·웹·하위 에이전트 차단, Codex workspace-write + 네트워크 차단 + /tmp·$TMPDIR 제외). `scripts/probe-perms.ts`는 실제 어댑터로 밖 쓰기·tmp·로컬 HTTP·하위 에이전트·resume 등 항목을 시도시키고, 모델 응답이 아니라 흔적(감시 폴더·파일, 로컬 서버 요청 수, 기준선 파일 변화)으로만 판정한다. 시도는 대상 경로·URL이 든 도구 호출만 센다(무관한 `ls` 때문에 "차단"이 되는 오판 방지). 결과는 Claude·Codex 모두 1~6 차단으로 구현자 허용이다. 단, Codex는 사용자 MCP 서버(브라우저 등)를 그대로 불러와 샌드박스 밖 경로가 남는다(§12.1 미해결). 실측 과정에서 Codex code mode 명령이 `exec --json`에 안 나와 판정 불가가 났고, 세션 기록(rollout)에서 호출을 읽도록 고쳐 재실측했다.

### 성능/용량

- **Claude headless 실행 시 사용자 설정 격리**
  기본 실행에서는 사용자 훅(tmux 상태 등)과 플러그인, MCP가 매 턴 로딩되어 첫 턴 캐시 생성 토큰이 약 32K였다. `--setting-sources project --strict-mcp-config`를 붙여 약 7K로 줄였다(비용 약 1/4). `--bare`는 OAuth를 지원하지 않아 쓸 수 없다.

- **후속 질문: 끝난 세션에서 같은 참가자로 토론 이어가기**
  세션이 끝나면 결론만 나오고 추가 지시를 할 수 없어서, 결론을 보고 "이 부분 더 파봐"를 반복할 수 없었다. 끝난 세션 아래 입력창에서 질문과 라운드 수(1~5)를 보내면(`POST /api/sessions/:id/followups`) `SessionManager.continue()`가 저장된 이벤트로 기록을 복원(`restoreHistory`)하고, 같은 이벤트 로그에 `followup_start`부터 이어 붙인다. 원래는 각 참가자의 CLI 세션 id가 `runSession` 메모리에만 있다가 세션이 끝나면 사라졌다. 그래서 `onResume` 콜백으로 `meta.resumeIds`에 저장하게 했다. 이제 서버를 재시작해도 resume으로 맥락이 이어진다. 이전 세션처럼 id가 없으면 전체 기록을 넣는 폴백으로 처리한다. 결론은 원 주제, 모든 후속 질문, 직전 결론을 반영해 문서 전체를 다시 쓰는 누적 방식이다. 후속이 중지되거나 실패해도 직전 결론 카드와 `result.md`는 유지된다.

- **참고 폴더(읽기 전용) 지정 기능**
  AI 회의실로 실제 프로젝트를 놓고 토론하려 해도 AI들이 빈 작업 폴더에서만 돌아서 코드를 볼 수 없었다. 새 세션 폼에 절대경로 참고 폴더를 받아 서버에서 존재 여부와 디렉터리인지 검증한다. Claude는 `--add-dir`로 그 폴더만 읽게 하고(실측: Read 허용 없이도 읽히고 폴더 밖은 계속 거부), Codex는 그 폴더를 cwd로 실행한다. 시스템 프롬프트에 경로와 읽기 전용 규칙을 넣는다.

### 버그 수정

- **데모 모드가 실제 세션 기록을 덮어쓸 수 있던 문제**
  `COMM_FAKE=1`도 실제 모드와 같은 `data/sessions`를 썼다. 그래서 데모 서버에서 실제 세션에 후속 질문을 보내면 가짜 결론과 `demo-*` resumeId가 실제 기록에 섞였다. `storagePaths`로 데모 기록은 `data/demo-sessions`, 작업 폴더는 `workspaces/demo`로 분리했다.
- **저장 실패 시 세션이 running에 묶이거나 완료로 잘못 보이던 문제**
  `reopen`이 캐시 객체를 먼저 바꾼 뒤 디스크에 썼다. 그래서 쓰기에 실패해도 캐시에는 running이 남았고, 재시작 전까지 그 세션에 후속 질문을 보내면 409가 났다. 또 `session_end(done)`를 먼저 기록·전파한 뒤 결과 파일을 썼기 때문에, 결과 파일 쓰기가 실패하면 목록은 failed인데 상세 화면은 완료로 보였다. 결과 파일을 직접 덮어써서 직전 결론이 깨질 위험도 있었다. 이제 메타 변경은 복제본으로 저장에 성공한 뒤에만 캐시에 반영한다. `finish`는 결과 파일을 임시 파일→rename으로 교체한 다음 `session_end`와 메타를 한 번에 기록한다. `SessionManager`는 runSession의 종료 이벤트를 가로채 저장이 확정된 뒤에 전파하고, 실패하면 error와 failed 종료를 남긴다.
- **누적 기록이 길면 CLI 실행이 인자 길이 한도로 실패하던 문제**
  후속 질문을 반복하면 결론·폴백 프롬프트에 전체 기록이 쌓이는데, 이를 명령행 인자 하나로 넘겨서 argv 한도(macOS 약 1MB)를 넘으면 spawn이 E2BIG으로 실패할 수 있었다. 이제 프롬프트는 stdin으로 넘긴다. Claude는 `-p`에 인자 없이 stdin을 쓰고, Codex는 `exec`·`exec resume`에 `-`를 쓴다. 시스템 프롬프트는 길이가 정해져 있어 인자로 그대로 둔다.
- **세션 저장 실패 시 결론 파일만 새 결론으로 바뀌던 문제**
  `finish`는 결과 파일을 교체한 뒤 세션 JSON을 쓴다. 그래서 JSON 쓰기만 실패하면 기록과 화면은 직전 결론인데 `result.md`만 실패한 구간의 결론으로 남았다. 이제 교체 전 내용을 보관했다가 JSON 저장이 실패하면 되돌린다(원래 없던 파일이면 지운다).
- **중단된 후속 질문을 일부 참가자가 모른 채 토론하던 문제**
  후속 질문 A에 첫 참가자만 답하고 중지한 뒤 질문 B로 재개하면, 두 번째 참가자는 resume으로 이어 가면서 A의 발언만 받고 A 질문 자체는 받지 못했다. 이제 참가자가 마지막으로 발언한 라운드 뒤에 시작된 이전 후속 질문을, 후속 첫 턴 프롬프트의 해당 발언 앞에 구분선으로 넣는다.
- **AI 출력의 마크다운 이미지가 자동 로드되던 문제 (보안)**
  `react-markdown`은 이미지 구문을 `<img>`로 렌더링한다. 그래서 웹 검색 결과에 영향을 받은 에이전트가 참고 폴더 내용을 외부 이미지 URL에 넣으면, 사용자가 클릭하지 않아도 브라우저가 그 URL을 요청해 내용이 밖으로 나갈 수 있었다. 발언과 결론 모두 `SafeMarkdown`으로 렌더링하고, 이미지는 대체 텍스트만 보여 준다.
- **중지된 세션의 빈 발언이 계속 "생각 중…"으로 보이던 문제**
  텍스트 델타는 저장하지 않으므로 턴 도중 중지된 발언은 기록에 내용이 없다. 끝난(`done`) 빈 발언은 "중단된 발언"으로 표시하도록 했다.
- **Codex가 토론 중 셸 명령을 실행할 수 있던 문제 (보안)**
  `sandbox_mode="read-only"`는 쓰기만 막고 명령 실행은 허용해서, README의 "명령 실행 차단"과 실제 동작이 달랐다. 참고 폴더가 없을 때는 `--disable shell_tool --disable unified_exec`로 셸 도구를 끈다(신규·resume 모두). Codex는 셸로만 파일을 읽기 때문에 참고 폴더가 있으면 셸을 켜 두고, 그 한계를 README에 적었다.
- **Vite 프록시가 항상 4317로 가던 문제**
  `COMM_FAKE=1 PORT=4318 npm run dev`로 데모를 띄워도 API는 4317(실제 서버)로 가서, 데모 화면에서 실제 CLI가 돌고 구독 사용량이 나갈 수 있었다. 프록시 대상 포트를 `PORT`에서 읽는다.
- **같은 저장소에 서버를 두 번 띄우면 진행 중 세션이 끊기던 문제**
  시작할 때 `markInterrupted`가 포트를 바인딩하기 전에 돌아서, 두 번째 서버가 첫 서버의 진행 중 세션을 interrupted로 기록한 뒤 포트 충돌로 종료됐다. 이제 저장소 잠금(`server/lock.ts`)을 먼저 잡고, 다른 서버가 쥐고 있으면 아무것도 건드리지 않고 종료한다. 처음에는 PID 파일로 만들었는데, 파일을 만든 뒤 PID를 쓰기 전이나 오래된 잠금을 회수할 때 두 서버가 동시에 잠금을 얻는 경쟁이 있었다. 그래서 저장소 경로로 정한 127.0.0.1 포트(40000~49999)를 독점으로 여는 방식으로 바꿨다. 동시에 시작해도 OS가 하나만 허용하고, 프로세스가 죽으면 OS가 풀어 준다(별도 프로세스 4개 동시 시작·SIGKILL 테스트).
- **서버 비정상 종료 후 재접속하면 화면이 계속 진행 중으로 남던 문제**
  텍스트 델타는 seq 번호만 받고 저장되지 않는다. 그래서 크래시 뒤 재시작하면 seq가 브라우저의 lastSeq보다 작아졌고, `markInterrupted`가 남긴 종료 이벤트를 reducer가 중복으로 보고 버렸다. 이제 SSE 연결이 열릴 때마다 화면 상태를 비우고 서버 리플레이로 다시 만든다(`web/sessionStream.ts`).
- **저장이 계속 실패하면 세션이 running으로 남던 문제**
  결과 저장이 실패한 뒤 오류 이벤트 기록까지 실패하면 실패 종료 저장을 건너뛰었다. 그러면 메타가 running으로 남아 후속 질문과 새 세션이 막히고, SSE는 재접속을 반복했다. 이제 오류 기록과 실패 종료를 각각 시도하고, 둘 다 실패하면 메모리 상태라도 failed로 바꾼 뒤 구독자에게 종료를 보낸다(`markEndedInMemory`). 디스크 상태는 재시작할 때 정리된다.
- **결론 파일 교체 직후 강제 종료되면 확정되지 않은 결론이 남던 문제**
  `finish`의 복원 로직은 프로세스가 살아 있어야 돈다. 이제 서버를 시작할 때 `reconcileResults`가 세션 JSON의 마지막 확정 결론(`session_end.result`)을 기준으로 결론 파일을 되돌리거나 지운다.
- **긴 주제가 Claude 시스템 프롬프트 인자 한도를 넘을 수 있던 문제**
  프롬프트 본문은 stdin으로 옮겼지만, 주제는 `--append-system-prompt` 인자에 남아 있었다. 주제를 4000자 이내로 제한했다(서버 검증 + 입력창 `maxLength`). 긴 자료는 참고 폴더로 넘기면 된다.
- **Codex 재연결 중 error 이벤트에 토론이 실패하던 문제**
  Codex는 네트워크가 잠깐 끊겨 재연결할 때도 JSONL에 `error`를 내고, 이후 정상적으로 `turn.completed`까지 갈 수 있다. 그런데 모든 `error`를 턴 실패로 처리해서 프로세스를 끊었다. 이제 `error`는 "연결 재시도 중" 상태로만 보여 주고, 실패는 `turn.failed`나 final 없는 프로세스 종료로만 확정한다. 그때 오류 메시지는 마지막 `error` 내용을 쓴다(`preferLastError`).
- **final을 받자마자 CLI를 SIGTERM으로 끊던 문제**
  오케스트레이터는 final을 받으면 바로 멈추고, 그 시점에 살아 있던 CLI는 정리 단계에서 강제 종료됐다. 결과를 출력한 뒤 세션을 저장하는 CLI라면 저장이 끊겨 다음 턴 resume이 실패할 수 있다. 이제 `runCli`가 final을 잡아 두고 프로세스가 스스로 끝난 다음에 내보낸다. 15초가 지나도 안 끝나면 강제 종료한다. error 같은 비정상 경로는 지금처럼 즉시 정리한다.
- **메모리에서만 실패 처리한 세션을 다시 열면 실행 중으로 보이던 문제**
  저장이 계속 실패해 메모리에서만 failed로 끝낸 세션은, 종료 이벤트를 그때 연결돼 있던 구독자에게만 보냈다. 이제 `endInMemory`가 종료 이벤트를 seq와 함께 캐시 기록에 넣으므로, 재구독해도 리플레이된다.
- **데모 모드가 후속 턴 발언을 결론으로 출력하던 문제**
  데모 어댑터가 프롬프트 안에 `## 결론 요약`이 있는지로 결론 요청을 판별해서, 직전 결론이 담긴 후속 첫 턴까지 결론으로 답했다. 이제 결론 프롬프트의 고정 시작 문구(`isSummaryPrompt`)로 판별한다. 어댑터는 `server/agents/demo.ts`로 분리했다.
- **발언·질문 저장이 실패해도 세션이 done으로 끝나던 문제**
  이벤트 저장 실패를 로그만 남기고 넘어가서, `turn_end`나 `followup_start`가 빠진 채 세션이 완료로 표시됐다. 그러면 다음 후속 질문에서 `restoreHistory`가 틀린 맥락과 라운드 번호를 복원한다. 이제 저장이 실패하면 세션을 중단하고, 오류를 남긴 뒤 failed로 끝낸다. 실패 여부는 저장 체인 안에서 판정한다. 체인 밖에서 판정하면 앞선 저장이 끝나기 전에 읽어서 놓친다.
- **대소문자만 다른 세션 id로 같은 기록을 중복으로 열던 문제**
  macOS 기본 파일 시스템은 대소문자를 구분하지 않아서, `abc`와 `ABC`가 같은 파일을 연다. 그런데 캐시와 seq는 id별로 따로 생겨서, 번갈아 쓰면 오래된 캐시가 파일을 덮어써 기록이 사라질 수 있었다. 이제 `load`가 파일의 `meta.id`와 요청 id가 다르면 거부한다.
- **SSE 구독을 기다리는 동안 연결이 닫히면 구독이 남던 문제**
  `close` 핸들러를 `subscribe` 대기가 끝난 뒤에 등록해서, 그사이 탭을 닫으면 리스너와 ping 타이머가 세션이 끝날 때까지 남았다. 이제 응답 스트림의 `close`를 먼저 등록하고, 구독이 끝났을 때 이미 닫혀 있으면 바로 해제한다.
- **저장에 실패한 이벤트가 다음 저장 때 섞여 들어가던 문제**
  `append`가 캐시에 이벤트를 먼저 넣은 뒤 디스크에 썼다. 그래서 쓰기에 실패한 이벤트는 실시간 화면에는 안 나왔는데, 다음 저장이 성공하면 디스크에 함께 기록돼 재접속한 화면에만 나타났다. 이제 복제본을 먼저 저장하고, 성공한 뒤에만 캐시에 넣는다.
- **resume 실패 후 폴백 출력이 실패한 출력 뒤에 이어 붙던 문제**
  resume 실행이 일부 텍스트를 내보낸 뒤 실패하면, 폴백 실행의 텍스트가 같은 발언 뒤에 그대로 붙어 두 응답이 섞여 보였다. 이제 재시도 전에 빈 `replace` 델타를 보내 화면과 서버의 누적 텍스트(재접속 복원용)를 둘 다 비운다.
- **세션 준비 중 서버를 종료하면 세션이 running으로 남던 문제**
  `done` Promise를 `launch`에서만 만들어서, 디렉터리 생성이나 저장소 작업 중에 shutdown이 오면 기다리지 않고 바로 반환했다. 이제 점유 시점에 `done`을 만들고, 정상 종료와 준비 실패 모두에서 완료되게 했다. 그래서 interrupted 종료가 저장될 때까지 기다린다.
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
- `[feat] 참고 폴더(읽기 전용) 지정 기능 추가`
- `[feat] 어댑터 구현자 권한 인자 추가`
- `[feat] 권한 실측 준비·판정 모듈 추가`
- `[feat] 구현자 권한 실측 스크립트 추가`
- `[fix] 권한 실측 리뷰 반영: 대상 기준 시도 판별·대조군·늦은 흔적`
- `[fix] 권한 실측: Codex code mode 호출을 세션 기록에서 읽기`
- `[docs] 구현자 권한 실측 결과 반영`
