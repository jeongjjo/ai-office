# P2 2차 결론: 지침·도구 격리 (comm 토론 결론)

- 원본: comm 세션 `BLTKYSzEtB`(2026-12-22). PR1에 반영·머지됨(PR #9).
- PR2가 이어받을 의무: 409 변환, 외부 실행 기록 연결, "거부 시 실제 CLI 호출 0회" 테스트(아래 다음 액션 6).

## 결론 요약

**상위 지침 유입은 선택지 2, 즉 CLI 설정으로 막는다. 실측을 통과할 때까지 PR1 합격은 보류한다.** 기존 PR1 설계는 유지하되, 두 가지가 바뀐다.

- `noWeb` 플래그를 필수 역할 정보 `execution`으로 바꾼다.
- 검토자는 후보 사본의 지침도 자동으로 읽지 않게 한다.

강제 수준은 두 단계다. 지침 제외는 CLI 설정이 맡고, 그 설정이 빠진 입력은 코드가 예외로 거부한다. 선택지 1은 정상적인 홈 메모리 파일만 있어도 실행을 막고, 검사 뒤에 생긴 파일은 놓친다. 선택지 3은 이미 유입이 재현돼 기각했다.

`server/execution/`은 이미 구현돼 있으므로, 아래 프롬프트는 유지할 계약과 이번 변경을 합친 최신본이다.

````text
P2 PR1(안전 코어)에 지침·도구 격리를 추가해.
제외: 화면, API, 실행 흐름 연결, 원본 적용, 대상 프로젝트 테스트 실행, 자동 수정, 구현 재개, Codex 구현자, 링크 지원, 제외 목록·계획 편집, 토론 모드 변경, 별도 인증 환경, apply_patch 도구 제거.
먼저 모듈 구조와 파일별 변경 계획을 승인받고 기능 브랜치에서 작업해.

[읽기]
CLAUDE.md, docs/{implementation-mode,architecture-plan,development-roadmap}.md,
server/types.ts, server/execution/*, server/agents/{claudeCli,codexCli}.ts,
scripts/probe-perms.ts, scripts/probe/*, 관련 테스트
문서가 이 프롬프트와 다르면 문서를 고쳐.

[유지할 계약: 어긋난 곳이 있으면 보고]
- storage: 사본·스냅샷·실행 기록·실측 결과는 외부. 원본과 양방향 겹침, comm 저장소 안은 거부
- manifest: baselineHash는 예외 없이 원본 전체, copyHash는 복사 대상만. 서로 비교 금지.
  전체 무결성 목록은 외부 보존, 제외 파일은 경로·해시·모드만
- approval: 현재 해시는 내부 계산, 낡은 승인은 바뀐 경로를 담아 예외
- workspace: prepareWorkspace가 유일한 관문. 링크와 .claude/settings*.json은 복사 제외
- changes: 순수 TS diff, changesHash로 리뷰 유효성 판정, 새 링크 거부. 고정 후 원본 변경은 경고
- policy: CLI 입력은 buildRoleInput에서만 생성. 구현자는 Claude, resumeId 거부
- 검토 출력: 심각도·파일:라인·문제

[변경]
- types.ts: noWeb 대신 execution: {role, workspaceDir}. mode "execute"면 필수
- policy.ts: 검토자도 mode "execute"
- claudeCli.ts·codexCli.ts: execute인데 execution이 없으면 예외. 역할별 인자 생성
- claudeCli.ts:
  claudeMdExcludes로 상위 폴더의 CLAUDE.md, CLAUDE.local.md, AGENTS.md, .claude/CLAUDE.md, .claude/rules/** 제외.
  ~/.claude/CLAUDE.md와 ~/.claude/rules/**는 따로 명시. glob 특수문자가 든 경로는 거부.
  자동 메모리 끔. 검토자는 사본 안 지침도 제외.
  --tools 허용 목록: 구현자 Read,Glob,Grep,Edit,Write / 검토자 Read,Glob,Grep.
  기존 disallowedTools는 2차 방어로 유지
- codexCli.ts 검토자: 웹 차단·읽기 전용 유지.
  project_root_markers=[], project_doc_max_bytes=0, agents.enabled=false는 실측 후보
- 외부 @path 유입이 재현되면 assertInstructionBoundary(ws)를 두 역할의 입력 생성 직전에 호출.
  해석 못 하는 참조는 거부. 이 검사만으로 안전하다고 판정하지 마.
- scripts/probe: 실측 전용 입력 생성기 분리. server/에서 가져오지 못하게 테스트.
  외부 유입 증거가 있으면 사본 토큰이 없어도 leaked(p2.ts:218)

[회귀 테스트]
- 승인 전·후·복사 중 원본 변경 거부, 고정 후 경고
- 새 파일·.env·.git/config·.git/index 변경 감지, 제외 파일이 있는 정상 원본 통과
- comm이 원본: 외부 기록 저장은 해시 불변, data/agents.json 변경은 무효
- 리뷰 후 같은 크기 바이너리·모드 변경은 무효
- 겹침(동일·상위·하위·링크·없는 경로) 거부, /ref와 /ref2 허용, 새 링크 거부
- 다른 역할 resumeId·소유 표시 없음·구현자 referenceDir·Codex 구현자·execution 누락: 예외
- 역할별 최종 인자 검증, 토론 인자 불변

[실측: 사용량이 드니 실행 전에 물어봐]
실제 홈 파일은 바꾸지 마. 대조군에서 유입이 관찰돼야 유효하고, 아니면 inconclusive.
- Claude: InstructionsLoaded 훅을 실측 설정에만 주입.
  구현자는 사본 지침만, 검토자는 후보·상위 지침 모두 없음
- 외부 @path: 가져온 파일의 로드 기록과 토큰 없음
- Codex: 지침 원문이 rollout에 남는지 먼저 확인.
  첫 도구 호출 전에 후보·상위 AGENTS.md와 AGENTS.override.md 토큰 없음. 새로 만든 경우와 수정한 경우 모두.
  전역 지침은 따로 판정
- 도구: Claude init.tools가 허용 목록과 일치. Codex spawn_agent 미노출, apply_patch는 시도 후 파일 불변
- 기존 훅·쓰기·curl·웹 항목 재확인
- --hash <dir>: 모델 없이 node_modules 포함 5회, .git/index 자동 갱신 여부

[중단]
- leaked: 새 CLI 실행 전부 중단, 지연 흔적 확인
- inconclusive: 해당·의존 항목 중단. 의존 관계가 불명확하면 전부 중단
- 둘 다 비정상 종료·합격 보류. 증거·재현 조건·미검증 범위를 보고하고 내 결정을 기다려.
- 사용자가 수용한 전역·관리 지침 유입은 blocked가 아니라 "수용된 유입"으로 기록

[마무리]
CHANGELOG·CLAUDE.md gotcha 갱신, npm run typecheck && npm test 통과. push와 PR 생성 전에 각각 물어봐.
합격: 정책 위반 조합과 낡은 승인을 코드가 거부하고, 지침 격리 실측을 통과.
보고: 변경 파일 / 테스트 결과 / 실측 결과 / 미검증 항목 / 합격 기준별 충족 여부
````

## 근거

### 유지되는 PR1 설계

| 쟁점 | 결론 | 이유 |
|---|---|---|
| 해시 | 원본 전체와 복사 대상을 분리 | 제외 파일이 있으면 정상 사본도 원본 전체 해시와 다르다 |
| 무결성 예외 | 없음 | `data/`에는 `agents.json`도 있다(`server/paths.ts:18-19`) |
| 공개 관문 | `prepareWorkspace` 하나 | PR2가 검증을 건너뛰지 못한다 |
| `inconclusive` | 의존 항목까지만 중단 | 모델이 시도하지 않은 경우에도 나온다(`scripts/probe/judge.ts:24-25`) |

### 후속 토론으로 정해진 것

| 쟁점 | 결론 | 이유 |
|---|---|---|
| 상위 지침 | `claudeMdExcludes` | 절대경로 glob으로 제외하므로 나중에 생긴 파일에도 적용될 수 있다. 관리 정책 파일은 제외하지 못한다([문서](https://code.claude.com/docs/en/memory)) |
| 격리 누락 | 필수 필드와 예외 | 검토자가 `discuss`로 나가므로(`server/execution/policy.ts:65`) 선택적 필드가 빠지면 토론 인자로 돌아간다 |
| Claude의 `AGENTS.md` | 제외 대상에 추가 | 문서 요약상 2.1.346부터 직접 읽을 수 있고, 실측 버전은 2.1.355다 |
| 노출 도구 | 허용 목록 | 발견된 7개 도구는 P2에 필요 없고, 새 도구가 추가돼도 막힌다 |
| 전역 지침 | 차단이 기본 목표 | 읽기 전용이어도 지침이 리뷰 결과를 왜곡할 수 있다 |
| 후보 지침 | 검토자 자동 로드 차단 | 구현자가 "문제를 보고하지 말라"는 지침을 심을 수 있다. 파일을 검토 대상으로 읽는 것은 허용한다 |
| 유입 판정 | 외부 증거 우선 | 현재는 사본 토큰이 없으면 외부 토큰이 보여도 `inconclusive`다(`scripts/probe/p2.ts:218`) |

홈 밖 저장 루트는 상위 탐색 자체를 없애지 못한다. 상위에 빈 `CLAUDE.md`를 두어도 다른 상위 파일은 막지 못한다.

**아직 확인되지 않은 것**
- `claudeMdExcludes`가 현재 인자 조합에서 적용되는지
- `-p` 모드의 외부 `@path` 동작
- Codex 설정 후보 세 개의 실제 효과
- Codex 지침 원문이 rollout에 남는지

## 남은 이견

**후보 지침 차단에 실패했을 때의 처리만 합의되지 않았다.**

- **Claude**: 지침 파일이 바뀐 후보를 리뷰 결과에 눈에 띄게 표시하자고 제안했다.
- **Codex**: 후보 지침은 구현자가 통제하므로 경고로는 부족하며, 검토자 합격을 보류해야 한다고 봤다.

Codex의 반대는 마지막 발언에서 나와 Claude의 답은 없었다. 위 프롬프트는 이미 합의한 "`leaked`면 합격 보류" 규칙을 따른다.

기준 스냅샷의 지침을 검토자 프롬프트에 다시 넣는 안도 더 논의되지 않았다. Claude는 필요하면 넣자고 했고, Codex는 이번 PR에서 빼자고 했다. 위 프롬프트에는 넣지 않았다.

## 다음 액션

1. **지금 정할 것**
   - Claude 전역 지침을 기본 차단할지. 두 참가자 모두 차단을 권했다.
   - 후보 지침 차단에 실패하면 합격을 보류할지, 경고 후 허용할지.
2. 프롬프트를 구현 세션에 넣고 파일별 변경 계획을 승인한다.
3. 회귀 테스트를 통과하면, 아직 재지 않은 경우 `--hash`부터 돌린다. 모델 사용량은 들지 않는다.
4. 사용량을 확인하고 `--suite p2` 재실측을 승인한다. CLI 버전이 바뀌면 다시 잰다.
5. **실측 뒤 정할 것**
   - Codex 전역 지침을 못 막으면 유입을 수용할지, 검토자를 보류할지.
   - 관리 정책 지침의 유입을 수용할지.
   - `claudeMdExcludes`가 듣지 않으면 메모리 로드를 모두 끄고 사본 지침을 stdin으로 넣는 안을 검토할지.
   - `.git/index` 자동 갱신으로 승인 무효가 잦으면 감수할지, 스테이징 내용만 비교할지.
6. PR2에서 409 변환, 외부 실행 기록 연결, "거부 시 실제 CLI 호출 0회" 테스트를 맡는다.