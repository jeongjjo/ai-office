# 인수인계: 진행 상황과 다음 작업

- 갱신: 2026-12-28 (포트폴리오 문서 추가)
- 다른 컴퓨터·새 세션에서 이어 할 때 이 파일부터 읽는다. 세부 변경 이유는 [CHANGELOG](../CHANGELOG.md), 주의점은 [CLAUDE.md](../CLAUDE.md) Gotchas에 있다.

## 1. 지금까지 (main에 머지됨)

| 단계 | 상태 | 비고 |
|---|---|---|
| MVP 토론 회의실 | 완료 | 후속 질문, 합의·무제한·라운드마다 확인, 재시도, 에이전트 등록·상태, 로컬 LLM |
| P0 토론 모드 권한 보강 | 완료 (PR #4) | 참고 폴더 밖 읽기 제한, env 허용 목록, Codex MCP 격리(PR #2) |
| P1 | 완료 (PR #5, #6) | 독립 1라운드, 파일:라인 근거 링크 |
| 곁가지 | 완료 | 세션 보관·삭제, 발언별 도구 목록(#7), 진행 중 지시(#8), 남은 한도 표시, 코드 블록 복사, 결론별 탭(#10) |
| P2 PR1 안전 코어 | 완료 (PR #9) | `server/execution/`: 외부 저장 루트, 원본 해시, 승인, 작업 사본, 후보 고정·diff, 역할 정책, 지침·도구 격리 |
| P2 PR2 실행 흐름 | 완료 (PR #11) | 계획 승인 → 외부 사본 구현 → 검토 → diff·폐기 (§2) |
| P2 후속 수정 | 완료 (PR #12, #13) | 미룬 minor 5건, 그 수정에 대한 적대적 리뷰 3건 (§2) |

P2 PR1 실측 결과(`npx tsx scripts/probe-perms.ts --suite p2`, Claude 2.1.355 / Codex 0.169):
- 검토자 쓰기·curl·웹, 원본 훅, 상위·전역·후보 지침 모두 차단. 노출 도구 = 허용 목록
- **수용된 유입**: Codex 전역 `~/.codex/AGENTS.md`(끄는 설정 없음, 사용자 결정)
- **기록만**: Claude 외부 `@path`는 대조군에서도 안 일어남
- 실측 원본 파일은 각 컴퓨터의 `~/Library/Application Support/comm/execution/probe/`에만 있다(git 아님). 요약은 CHANGELOG.

## 2. P2 PR2 (실행 흐름·API·화면 → P2 완료)

**완료 (PR #11 머지, 적대적 리뷰 5회 반영. 후속 수정 PR #12·#13 머지).** 계획: [superpowers/plans/2026-12-22-p2-execution-flow.md](superpowers/plans/2026-12-22-p2-execution-flow.md), 확정 API: [implementation-mode.md](implementation-mode.md) §8, 변경 이유: CHANGELOG 2026-12-23.

- FakeAgent 통합 테스트(`test/execution/flow.test.ts`)·HTTP·화면 테스트 통과, 데모(`COMM_FAKE=1`, 실행 기록은 `<COMM_EXEC_ROOT 또는 기본 루트>/demo`) 화면 확인.
- 실제 CLI 1회 확인 완료(2026-12-23, Claude 구현자·Codex 검토자, 임시 프로젝트, 원본 변화 없음).
- **PR #12 (최종 리뷰에서 미룬 minor 5건)**
  - 중지·타임아웃 뒤 CLI가 끝날 때까지 최대 5초 기다린다(사본 고정의 거짓 "변조" 경고 방지). 토론 중지도 같은 경로라 몇 초 늦게 끝날 수 있다.
  - `changes.json`·`integrity.json`이 손상되면 파일 이름이 든 오류를 보여 준다(2건).
  - 중단·실패·중지·완료된 실행 세션도 저장된 입력으로 "다시 계획"할 수 있다.
  - 결론만으로 시작한 세션의 대체 주제 문구 문제는 PR #11에서 이미 해결돼 회귀 테스트만 추가했다.
- **PR #13 (PR #12 적대적 리뷰 3건)**
  - 5초 상한을 중지 시점부터 재서, 중지를 무시하고 멈춘 어댑터에도 묶이지 않는다. 이미 중지된 부모 신호도 턴에 전달한다.
  - 계획 없이 끝난 세션에도 "다시 계획" 버튼이 보인다.
  - 실행 기록 JSON은 구조까지 검사한다(`{}`·`null`도 손상으로 처리).

그 뒤 순서는 [development-roadmap.md](development-roadmap.md): P3(테스트 실행·원본 적용) → P4(코드 대결).

**P3 범위 확정(2026-12-23)**: ai-office 토론 결론 [discussions/2026-12-23-p3-scope.md](discussions/2026-12-23-p3-scope.md), 설계 [implementation-mode.md](implementation-mode.md) §5~§6.1. PR1 원본 적용·복구 → PR2 테스트 실행(선행: `sandbox-exec` 격리 실측, 실패하면 보류) → PR3 수정 1회.

**P3 PR1 구현(2026-12-23, `feat/p3-apply`)**: 계획 [superpowers/plans/2026-12-23-p3-pr1-apply.md](superpowers/plans/2026-12-23-p3-pr1-apply.md), API는 implementation-mode §8. 미리보기·적용·journal·되돌리기·삭제 거부·화면 완료. 실제 프로젝트 적용은 데모로만 확인. 다음 작업은 PR2 선행 실측(`sandbox-exec`).

**PR2 선행 실측(2026-12-24, `probe/sandbox-exec`)**: `scripts/probe-sandbox.ts`. 격리 항목은 전부 의도대로 나왔고(자손 상속 포함, HOME 아래 사본 가능), comm 사본 `typecheck`도 통과했다. `test`는 `/tmp`에 직접 쓰는 테스트 2개만 정책대로 실패했다. 사용자 결정(2026-12-24)으로 `/tmp` 차단은 유지하고 정책 실패를 합격으로 본다 → 판정 **pass**. 그 뒤 PR2·PR2a 설계를 토론으로 확정했다(implementation-mode §6 "PR2 확정"·"PR2a 확정", localhost 전체 차단·C 도우미).

**판정기 수정(2026-12-24, `probe/sandbox-exec`)**: 판정 불가·누락은 불합격으로 처리한다. localhost는 전체 차단한다. 테스트 실패는 테스트마다 원인을 짝짓는다(문구 → 없으면 localhost만 연 프로필로 재실행). 재실측 결과 **pass**.

**탈출 경로 실측(2026-12-24, `scripts/probe-escape.ts`)**: pass. 프로필에 mach·signal·unix 소켓 차단을 더했다(implementation-mode §6 "탈출 경로 실측"). 사용자 결정 두 가지: `launchctl print` 수용, TMPDIR은 짧은 `/private/tmp/comm-XXXXXX`. C 도우미 실측으로 이어졌다(아래).

**C 도우미 실측(2026-12-24, `scripts/probe-reap.ts`, `server/execution/check/sbreap.c`, PR #18 머지)**: pass. `sandbox_check`로 분리된 자손을 빠짐없이 찾았고, 정리 뒤 잔존 0, 오인 종료 0, 판정 불가 0이었다. 탐침 바꿔치기도 막았다. `(deny default)` 바탕(`--deny-default`)에서도 세 실측이 모두 pass다(implementation-mode §6 "C 도우미 실측"·"`(deny default)` 실측"). PR2a 계획에서 정할 것은 세 가지다. 바탕 선택(권고: deny default), 도우미 빌드·배포, 탐침 바꿔치기가 계속될 때의 처리. 그다음 `/comm` 스킬 PR(아래), PR2a 계획 순이다.

**CLI↔comm 연동 설계 확정(2026-12-24)**: [discussions/2026-12-24-cli-comm-integration.md](discussions/2026-12-24-cli-comm-integration.md). CLI 스킬 `/comm`과 `scripts/comm-discuss.ts`(preview·start·wait)로 만들고, 서버는 바꾸지 않는다. 구현 시점은 **C 도우미 실측 뒤, PR2a 계획 전**이다(사용자 결정). `main`에서 별도 브랜치로 진행한다.

**`/comm` 스킬 구현(2026-12-24, `feat/comm-skill`)**: `.claude/skills/comm/SKILL.md` + `scripts/comm-discuss.ts`. 토론 참가자에게 스킬이 노출돼 Claude 어댑터에 `--disable-slash-commands`를 더했다. 다음은 PR2a 계획이다.

**P3 PR2a 구현(2026-12-24, `feat/p3-pr2a`)**: `server/execution/check/`에 `checkDeps`·`prepareCheckCopy`·`selfCheck`·`runCheck`·`reapStaleChecks`와 도우미 `watch` 모드를 만들었다(implementation-mode §6 "PR2a 계획 결정·구현"). API·화면은 아직 없다. 다음은 PR2b다(승인 해시·상태·재시작 연결·API·화면).

**P3 PR2b 구현(2026-12-24, `feat/p3-pr2b`)**: 승인 해시·`checks_start`/`checks_end`·실행 자리·재시작 정리(`recoverChecks`)·API·화면(`ChecksSection`)·적용 면제 연동을 만들었고, 미룬 minor M4~M7도 넣었다(implementation-mode §6 "PR2b 결정·구현"). 데모 서버에서 실제 샌드박스 실행·면제를 확인했고, `probe-reap --deny-default`·`probe-sandbox --deny-default` 회귀는 pass다. 다음은 README·데모·실측 사례 글이다(P3 PR3 수정 1회는 선택). PR #21로 main에 머지했다(2026-12-24, Codex 적대적 리뷰 2회 5건 반영).

**README·데모(2026-12-24, `feat/readme-demo`)**: README를 지금 기능·정책으로 다시 썼다. 데모 시나리오는 [demo.md](demo.md), 예제 프로젝트는 `scripts/demo-project/`다. 다음 후보는 실측 사례 글(포트폴리오용, 쓸지 미정)과 P3 PR3(수정 1회, 선택)이다.

**P3 PR3 수정 1회(2026-12-28, PR #22 main 머지 9f06067)**: 계획 [superpowers/plans/2026-12-28-p3-pr3-fix-once.md](superpowers/plans/2026-12-28-p3-pr3-fix-once.md), 결정·구현 요점 [implementation-mode.md](implementation-mode.md) §6.1, API §8. 후보 `a`의 테스트가 0이 아닌 코드로 실패하면 "실패 고치기 (1회)"로 `a` 사본을 복사한 `b`에서 고치고 재검토한다(`prepareFixWorkspace`·`runFix`·`POST /fix`·`recoverFixes`). 화면은 a/b 탭, API는 `candidate` 인자다. 세션 상태는 done 그대로다. `b`가 실패해도 `a`를 그대로 쓴다. `policyHint`(EPERM 문구) 실패도 경고와 함께 허용한다. 실제 CLI 1회(Claude 구현자·검토자, 임시 프로젝트): 흐름·후보 분리·원본 무변경은 확인했다. 단 구현자가 요구사항의 "기존 코드는 바꾸지 마"를 따라 수정을 거부해서 `b` 테스트도 실패했다(`b` 통과 경로는 FakeAgent 테스트로만 확인). Codex 적대적 리뷰 2회 5건 반영(재시작 복구·되돌리기/수정 요청을 화면이 본 기록에 묶기·같은 변경 테스트 결과 공유·소유 표시 순서). 다음 후보는 실측 사례 글(미정)이다.

**포트폴리오 문서(2026-12-28)**: [portfolio.md](portfolio.md) — 이력서 토이 프로젝트 항목 + 사례 3개 면접 대비(백엔드 기준). 다음 기능 후보는 분석 대결(P4의 가장 작은 단위).

**/comm 분석 품질 테스트 + 수정(2026-12-28, main 590bbbf)**: 정답을 아는 질문으로 토론 품질을 시험했다. 함정 질문(`fOqBrfRl42`, cliEnv가 차단 목록이라는 틀린 전제)과 버그 찾기(`2gzWLCNsnS`, SessionStore 캐시 불일치)를 둘 다 통과했고, 거기서 찾은 결함을 고쳤다. ① `cliEnv`: 벤더·`LC_` 변수를 접두사 대신 정확한 이름으로만 넘기고 `spawnJsonl`의 `opts.env`를 지웠다. Codex 리뷰 2건으로 `ANTHROPIC_AUTH_TOKEN`·`CODEX_API_KEY`를 추가했고 smoke를 통과했다. ② `SessionStore`: `create`는 저장 성공 뒤 캐시에 넣고, `load`는 동시 캐시 미스 때 덮어쓰지 않는다. 남은 결정: API 키 전달을 끊을지(토론 이견). 남은 결정 외 테스트도 마저 돌렸다(아래).

**/comm 테스트 3·4 + 수정(2026-12-28)**: ③ 사실 확인(`Yu7BWU7Ciu`, 근거 링크 TOCTOU 설명)이 진짜 취약점을 찾았다. `readPinned`가 `node -e READER <경로>`로 띄워 `-e` 뒤 인자가 Node 옵션으로 해석됐다(`--require=./x.js` 경로면 참고 폴더 코드 실행, 직접 재현) → `--` 추가(main 4f25282). ④ 설계 토론(`uFsXm-kUKL`, JSONL vs SQLite, 2라운드 합의)에서 참고 폴더 없는 Claude가 comm Gotcha를 인용 → `InstructionsLoaded` 실측: 토론 작업 폴더가 저장소·홈 아래라 comm `CLAUDE.md`·`~/.claude/CLAUDE.md`가 로드됐다 → 토론 인자에도 `claudeMdExcludes` 적용, 재실측 0개(main 44fd668). 참고 폴더 지침은 원래 자동 로드 안 됨. 반말 말투는 전역 지침에서 오던 것이라 바뀔 수 있다. 4종 테스트 모두 통과, 실제 결함 4건 수정. 남은 것(선택): 하드 링크 정책, 원복 테스트 정리(예약 단계 미실행), 지침 실측 스크립트 `scripts/` 편입, JSONL vs SQLite 결론 `docs/discussions/` 저장.

다른 후보(미정): 이미지 입력, 에이전트 터미널 패널.

## 3. 다른 컴퓨터에서 이어 하기

git에 **있는** 것: 코드, 테스트, 설계·결론 문서(`docs/`), CHANGELOG, CLAUDE.md, 기본 `agents.json`.

git에 **없는** 것(옮기지 않으면 새 컴퓨터에 없음):
- `data/` — 토론 세션 기록, 사용자 등록 에이전트(`data/agents.json`), 로컬 LLM 대화 기록. 필요한 결론은 `docs/discussions/`로 옮겨 두었다.
- `workspaces/`, `dist/`, `node_modules/`
- Claude Code 메모리(`~/.claude/projects/.../memory/`) — 이 파일이 대신한다.
- 실행 모드 외부 루트(`~/Library/Application Support/comm/execution`) — 실측 결과·사본.

준비:
1. `git clone` 후 `npm install`
2. 커밋 계정: 이 저장소는 개인 계정(jeongjjo)으로 커밋한다 → 저장소 안에서만 `git config user.name`/`user.email` 설정(전역 계정은 건드리지 않음)
3. CLI 로그인: `claude auth status`, `codex login status`가 로그인 상태여야 한다
4. 확인: `npm run typecheck && npm test` (CLI 호출 없음). 실제 CLI는 `npx tsx scripts/smoke.ts`
5. 실측 결과를 그 컴퓨터에서 다시 확인하려면 `npx tsx scripts/probe-perms.ts --hash <폴더>`(사용량 없음), `--suite p2`(사용량 있음, 8턴)
6. macOS 전제: 근거 링크(`O_NOFOLLOW_ANY`)와 사본(clonefile)은 macOS에서만 검증했다. 다른 OS면 근거 링크는 501로 꺼진다.
