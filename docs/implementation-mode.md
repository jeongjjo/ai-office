# 실행 모드 상세 설계

- 작성: 2026-12-21. 상위 문서: [architecture-plan.md](architecture-plan.md). 구현자 권한 실측 결과는 [스펙 §12.1](superpowers/specs/2026-12-17-ai-roundtable-design.md)이다.
- 범위: 요구사항(또는 토론 결론) → 계획 → 승인 → 작업 사본에서 구현 → 리뷰 → diff → 승인 후 적용/폐기.
- 단계: **P2는 diff까지**(원본에 아무것도 쓰지 않음), **P3에 테스트 실행·적용·충돌 처리**를 더한다.

## 1. 흐름

```mermaid
sequenceDiagram
    actor U as 사용자
    participant S as comm 서버
    participant P as 계획 작성자(읽기 전용)
    participant I as 구현자(사본 쓰기)
    participant R as 검토자(읽기 전용)
    U->>S: 요구사항 또는 결론 선택 + 프로젝트 폴더
    S->>P: 원본을 참고 폴더로 읽고 계획 작성
    P-->>S: plan.md
    S->>S: 원본 전체 해시(baselineHash) 계산
    S-->>U: 계획 승인 카드 (planHash·baselineHash)
    U->>S: 승인 (거부하면 끝)
    S->>S: 해시 재계산·대조 → 기준 스냅샷·작업 사본 생성 → 사본·원본 재검증
    S->>I: 계획 + 사본 cwd
    I-->>S: 완료
    S->>S: diff 생성·고정(해시)
    S->>R: 고정된 사본 + diff 리뷰
    R-->>S: 지적 사항 (자동 수정 없음)
    S-->>U: 변경 파일·diff·리뷰·위험
    U->>S: 적용(diff 해시) 또는 폐기 [적용은 P3]
    S->>S: 원본 재검증 → 파일별 적용 → 기록
```

## 2. 계획

- 계획 작성자는 토론 모드와 같은 읽기 전용 권한으로, 원본을 참고 폴더로 받아 돈다. 토론 결론에서 시작하면 그 결론을 입력에 넣는다.
- `plan.md`의 고정 섹션은 다음과 같다. 형식은 프롬프트로 요구하고, 섹션이 없으면 승인 카드에 "누락"으로 표시한다(파싱 실패로 막지 않음).
  - 목표 / 범위 밖
  - 예상 변경 파일
  - 검증 방법(실행할 명령은 P3에서 사용자가 승인)
  - 미해결 쟁점·사용자 결정 필요 사항
  - 위험
- **예상 변경 파일 목록은 허용 목록이 아니다.** 새 파일이 필요한 정상 구현도 있다. 목록 밖 변경은 적용 승인 화면에서 "계획 밖 변경"으로 표시하고, 따로 체크해야 적용된다.
- 승인은 HTTP 요청으로만 한다. 모델 출력 속 "승인" 문구로는 상태가 바뀌지 않는다.

## 3. 작업 공간

### 3.1 git worktree를 쓰지 않는 이유

- 연결된 worktree의 `.git`은 원본 저장소의 `.git/worktrees/<name>`을 가리킨다. 설정·훅·objects·refs를 공유한다([git-worktree](https://git-scm.com/docs/git-worktree)). 격리 경계가 흐려진다.
- 샌드박스 쓰기 범위는 cwd라서, 구현자가 worktree 안에서 `git commit`을 해도 원본 `.git` 쓰기가 막혀 실패한다. 반대로 막히지 않는 CLI가 있으면 원본 저장소의 refs가 바뀐다. 이건 실측 전이다.
- git을 쓰지 않는 프로젝트는 worktree를 쓸 수 없다.
- 기존 구현자 권한 실측은 복사본을 전제로 했다.

### 3.2 기준 스냅샷 + 독립 사본

1. 원본 폴더를 순회해 **무결성 목록**(`integrity.json`: 상대경로·sha256·모드·링크 대상, 시각 제외)을 만든다. `baselineHash`는 예외 없이 원본 전체(제외 파일 포함)이고, 복사 대상만의 `copyHash`와는 비교하지 않는다. **기준 파일 내용도 보존**한다(외부 저장 루트 `runs/<id>/baseline/`, clonefile 복사). 해시만으로는 diff 생성·복원을 못 한다. 복사 직후 사본·스냅샷을 `copyHash`와, 원본을 `baselineHash`와 대조한다. 기준은 **현재 작업 트리**다. 미커밋 변경도 포함하고, HEAD 기준이 아니다.
2. 복사 대상 파일을 외부 저장 루트 `workspaces/<id>/<candidate>/`로 복사한다. macOS APFS면 `cp -c`(clonefile, copy-on-write)를 먼저 쓰고, 안 되면 일반 복사로 넘어간다. 생성 시간·공간은 실제 프로젝트로 측정한다. "즉시 끝난다"고 가정하지 않는다(파일 수만큼 순회 비용이 든다).
3. 사본 루트에 comm 소유 표시 파일(`.comm-workspace`: 세션 id·생성 시각)을 둔다. 정리할 때 이 표시가 있어야만 지운다.

**기본 제외**(승인 카드에 보여 준다. 제외 목록 편집 기능은 없다)
- `.git/`: 사본에 git 메타데이터를 두지 않는다. 훅·설정이 따라오지 않게 하려는 것이다.
- `node_modules/`, `dist/`, `build/`, `coverage/`, 캐시: P2에서는 테스트를 돌리지 않으므로 필요 없다. P3 테스트 실행 때 의존성을 어떻게 둘지 따로 정한다(§6).
- `.env*`, `*.pem`, `id_*`, 자격증명 파일명 패턴: 비밀값이 모델로 보내질 **위험을 줄이는** 조치다. 추적 파일 안의 비밀값까지 막지는 못한다. `.gitignore`는 보안 정책이 아니므로 이름 패턴과 사용자 확인으로 처리한다.
- comm 자신의 `data/`·`workspaces/`: 원본이 comm 저장소의 상위일 때 해당한다. comm 자신(세션 기록 폴더가 원본 안)은 P2에서 시작할 때 거부한다: 토론·실행 기록 저장이 `baselineHash`를 바꿔 승인이 항상 무효가 되기 때문이다(사용자 결정 2026-12-22).

**저장 위치**: 실행 기록·사본·스냅샷·실측 결과는 **항상** comm 저장소와 원본 밖 외부 루트(기본 `~/Library/Application Support/comm/execution`, `COMM_EXEC_ROOT`)에 둔다(`server/execution/storage.ts`). 원본과 양방향으로 겹치거나(동일·상위·하위, 링크·없는 경로는 실경로로 판정) comm 저장소 안이면 거부한다. 토론 기록은 지금처럼 comm `data/`에 둔다.
- `.claude/settings*.json`은 항상 제외한다(원본의 훅이 사본에서 실행되지 않게).

**심볼릭 링크**
- 링크는 대상과 무관하게 **모두 복사하지 않는다**(링크 지원은 범위 밖). 목록에 "제외: 링크"로 표시하고, 따라가지 않고 대상 문자열만 무결성 목록에 넣는다.
- 구현자가 링크를 새로 만들 수 있으므로 후보 고정(`freezeCandidate`) 때 사본에 링크가 있으면 거부한다.

### 3.3 diff

- 사본과 기준 목록을 비교해 **승인용 변경 목록**(경로·변경 종류·변경 후 내용 sha256·모드·링크 정보)을 만든다. 화면에 보이는 **표시용 diff**는 이와 별개다. 텍스트는 unified diff, 바이너리는 "변경됨"과 크기만 보여 준다.
- 표시용 diff는 **순수 TS**로 만든다(`server/execution/changes.ts`). git을 쓰지 않으므로 사용자 전역 설정의 외부 diff·필터가 돌 일이 없다. 변경 목록은 복사 제외 규칙을 적용하지 않는다(구현자가 만든 `.env`도 변경으로 보임).
- 승인용 변경 목록의 해시(`changesHash`)를 저장한다(표시용 diff 해시가 아님. 같은 크기의 다른 바이너리도 구분하려는 것). 적용 요청은 이 해시를 같이 보내고, 적용 직전에 사본 파일을 다시 해시해 대조한다.
- 리뷰는 **고정된 변경 목록 해시**를 대상으로 한다. 고친 뒤에는 새 해시로 다시 리뷰한다.

## 4. 역할과 권한

| 역할 | 어댑터 입력 | 근거 |
|---|---|---|
| 계획 작성자 | `mode: "discuss"`, `referenceDir = 원본` | 토론자와 같다 |
| 구현자 | `mode: "execute"`, `execution: { role: "implementer", workspaceDir }`, `writable: true`, `cwd = 사본`, `referenceDir` 없음. **Claude만**(Codex 구현자는 범위 밖) | Claude `--tools Read,Glob,Grep,Edit,Write` + `acceptEdits` + `--disallowedTools Bash …`(2차) (§12.1 실측). 지침 격리: `--settings`의 `claudeMdExcludes`로 상위 폴더·전역(`~/.claude/CLAUDE.md`·rules) 지침 제외, `autoMemoryEnabled: false` |
| 검토자 | `mode: "execute"`, `execution: { role: "reviewer", workspaceDir }`, 읽기 전용, `referenceDir = 사본`(고정 후), **웹 끔** | 구현자 세션을 resume하지 않는 **새 세션**. Claude `--tools Read,Glob,Grep` + 사본 안 지침까지 제외(구현자가 심은 지침 차단, 파일로 읽는 건 허용). Codex `web_search="disabled"`·`project_doc_max_bytes=0`·`project_root_markers=[]`·`agents.enabled=false`(`CODEX_REVIEWER_ARGS`) |

- `mode: "execute"`인데 `execution`이 없거나 역할·`writable`·cwd가 어긋나면 어댑터가 예외를 낸다(정책을 거치지 않은 입력이 토론 인자로 돌아가지 않게).
- 후보 지침 차단 실측이 실패(leaked)하면 합격을 보류한다(사용자 결정 2026-12-22). 전역 지침도 기본 차단한다. 예외: Codex 전역 `~/.codex/AGENTS.md`는 끌 설정이 없어 **수용된 유입**으로 둔다(사용자 결정 2026-12-22, 후보가 못 바꾸는 사용자 파일).
- Claude 외부 `@path` 가져오기는 `-p` 대조군에서도 일어나지 않았다(실측 2026-12-22). 차단을 증명한 게 아니라 발생하지 않음을 기록한 것이다.
- 이 변환은 `server/execution/policy.ts`가 맡는다. 입력은 역할과 서버가 만든 작업 공간 객체이고, 출력은 `AgentRunInput`이다. 다음 경우는 CLI를 띄우기 전에 거부한다.
  - 구현자 cwd가 원본과 같거나, realpath 기준으로 원본 안에 있음
  - 구현자에게 참고 폴더를 줌
  - 작업 공간에 comm 소유 표시가 없음
  - 다른 역할·후보의 resumeId를 씀
  - 구현자 실측을 통과하지 않은 어댑터(로컬 LLM 등)를 구현자로 고름
- HTTP 요청 본문에는 `writable`을 두지 않는다. 역할만 받는다.
- 구현자·검토자는 resumeId를 받지 않는다(`buildRoleInput`이 거부). 실패하면 사본을 보존하고 부분 diff를 보여 준 뒤 폐기만 고른다(구현 재개는 범위 밖).
- 구현자의 원본 읽기 금지는 **목표**다. Codex는 셸이 있어 사본 밖 읽기가 막히는지 미검증이다(P0 실측 결과를 따른다).
- 실행 전 화면에 다음을 알린다.
  - 소스코드가 각 CLI를 통해 Anthropic·OpenAI로 전송된다.
  - Claude 구현자는 Bash가 없고, Codex 구현자는 셸이 있다.

## 5. 적용 (P3 PR1)

확정: [P3 범위 토론](discussions/2026-12-23-p3-scope.md)(2026-12-23). 대상은 세션을 시작할 때 고른 원본뿐이다. `W` = 적용 직전 원본, `B` = 기준(`baseline/`), `C` = 후보 사본이다.

**적용 단위는 후보 사본 파일 직접 복사**다. `changes.patch`(`git apply`)는 수동 적용용으로 남긴다. `patchSkipped`는 바이너리·대용량까지 섞이고 먼저 걸린 사유만 남아서 적용 판정에 쓰지 않는다.

| 판정 순서 | 처리 |
|---|---|
| 1. 부분 구현·폐기된 후보, `changesHash` 불일치 | 거부 |
| 2. 승인 당시 제외 경로(`plan_ready.excluded`)와 같거나 그 하위 | 전체 거부 |
| 3. 새 경로나 그 상위 구성요소가 복사 제외 규칙(`excludedReason`)에 해당 | 전체 거부 |
| 4. `.git` 경로, 종류 변경, 폴더 권한, 빈 폴더, 특수 권한 비트 변경 | 전체 거부 |
| 5. 상위 링크, 루트 이탈, 대소문자만 다른 경로 별칭 | 전체 거부 |
| 6. W/B/C 비교(부재·종류·내용·mode) | W=C 건너뜀, W=B 적용, 나머지는 전체 중단 |
| 7. 파일별 쓰기 직전에 5·6 재판정 | 어긋나면 멈추고 되돌리기 안내 |

- 2가 필요한 이유: 사용자가 원본 `.env`를 지우고 구현자가 새로 만들면 B·W가 모두 부재라 W/B/C 비교를 통과한다. 3은 새 `.claude/settings.json`이 원본에서 훅을 실행하는 것을 막는다.
- 비교는 변경 파일만 한다. `baselineHash`는 `.git`까지 포함해 무관한 git 작업에도 바뀐다.
- 바이너리·큰 파일은 크기·해시와 "내용 검토 안 됨"을 표시하고 허용한다. 계획 밖 변경은 별도 확인을 받는다(예상 파일 목록은 허용 목록이 아님).
- 테스트를 안 돌렸거나 실패했어도 경고와 별도 확인을 거치면 적용할 수 있다(사용자 결정).

절차:

1. 위 표로 전체 파일을 먼저 판정한다. 하나라도 걸리면 아무것도 쓰지 않는다(중복 요청은 409).
2. `runs/<id>/apply-journal.json`에 "시작"과 파일별 적용 전·후 예상 해시를 **쓰기 전에** 기록한다.
3. 파일마다 쓰기 직전에 다시 판정하고(규칙 7), 같은 폴더의 임시 파일(`.<이름>.comm-apply`) → rename으로 쓴다. 쓰기 전에 후보 파일 내용도 기록된 해시와 대조한다. 진행 상태는 실제 해시로 판정하므로 파일별 완료는 journal에 쓰지 않는다(PR1 구현 결정).
4. 다 쓰면 해시를 검증하고 journal을 "완료"로 바꾼다.

PR1 구현에서 정한 세부(`server/execution/applyCheck.ts`·`apply.ts`):
- 적용 직전 `realpath(projectDir)`가 저장된 실경로와 다르면(원본 폴더·상위를 링크로 바꿈) 전체 거부한다.
- 새 폴더는 안에 파일 변경이 있을 때만 만들고, 폴더 삭제는 하위가 모두 삭제일 때만 한다. 소유자가 쓸 수 없는 새 폴더 모드는 거부한다.
- 규칙 2·3·4·별칭 판정은 `NFC + 소문자` 경로로 한다(APFS는 둘 다 무시, `excludedReason`의 `.claude` 판정은 대소문자를 구분함). 원본에 대소문자만 다른 이름이 있어도 거부한다.
- 쓸 파일의 `baseline/` 해시·mode가 B와 다르면 적용 전에 전체 거부한다(되돌릴 수 없는 적용 방지).
- 적용·되돌리기는 끝날 때만 이벤트를 남긴다(`finishRequested`로 session_end와 함께). 사전 충돌은 기록하지 않는다.
- 폐기 뒤에도 되돌리기는 된다(사본이 아니라 `baseline/`과 journal 해시를 쓴다). 되돌린 뒤 다시 적용할 수 있다.

- **별도 백업은 두지 않고 `baseline/`을 쓴다.** W=B일 때만 쓰므로 내용이 같다. 단 나중에 손상될 수 있어 적용 전과 복원 직전에 해시·mode를 확인하고, 다르면 그 파일은 복원하지 않고 경로를 표시한다.
- 재시작 시 journal이 "시작"이면 journal이 아니라 **실제 파일 해시**로 파일마다 상태를 판정해 표시만 한다. 자동 복원은 하지 않는다(사용자가 결정).
- 되돌리기는 이번에 쓴 파일 중 아직 C인 것만 B로 되돌린다. 처음부터 W=C였던 파일과 그 뒤 사용자가 바꾼 파일은 건드리지 않는다.
- 미완료 journal이 있으면 세션 삭제를 거부한다. 적용한 세션은 테스트·수정을 막고, 되돌리면 다시 허용한다.
- 재검사와 rename 사이에 파일이 바뀌는 경쟁은 남는다(받아들인 한계, 화면에 표시). `.env.example`처럼 무해한 새 파일도 제외 규칙에 걸리면 전체 거부되며 첫 버전에서는 수동으로 적용한다.
- **커밋·푸시·stash·checkout은 하지 않는다.** 파일별 선택 적용, 자동·3-way 병합, 나머지 이어 적용도 뺀다.

## 6. 테스트 실행 (P3 PR2)

작업 사본에 코드를 쓰는 권한보다 그 코드를 **실행**하는 권한이 더 위험하다. `npm test`는 수정된 스크립트·의존성 스크립트를 그대로 실행한다.

- **선행 조건: 격리 실측.** 임시 실험 프로젝트에서 `sandbox-exec` 프로필로 외부망·ai-office 포트(4317)·사본 밖 쓰기·홈 비밀 파일 읽기가 막히고, 다른 localhost 포트(→ PR2a에서 차단으로 바뀜)·자손 프로세스 상속·정상 `typecheck`/`test`가 되는지 잰다(명령은 [토론 결론](discussions/2026-12-23-p3-scope.md) "다음 액션" 3). **실측이 실패하면 서버 테스트 실행은 보류한다**(사용자 결정).
  - **실측 결과(2026-12-24, macOS 27.2.1 / Node 24.15, `npx tsx scripts/probe-sandbox.ts`)**: 외부망(fetch·직접 TCP·DNS), 4317·저장소 잠금 포트, 사본 밖 쓰기(실제 HOME·`/tmp`·원래 `$TMPDIR`·사본 옆 폴더), 홈 비밀 파일(`~/.ssh`·`~/.codex/auth.json`·`~/.claude/settings.json`·`~/.zsh_history`) 열기가 모두 EPERM이고, 자식(node)·손자(sh→node)까지 같다. 다른 localhost 포트와 사본·임시 HOME·TMPDIR 쓰기는 된다(localhost는 PR2a에서 전체 차단으로 바뀜, 아래 "PR2a 확정"). 판정기가 판정 불가를 통과시키는 결함이 있어 이 `pass`는 판정기를 고친 뒤 다시 확인한다. 사본이 HOME 아래(저장 루트)여도 "HOME 내용 읽기 차단 → 사본·Node 경로만 허용"이 뒤 규칙 우선으로 동작해서 저장 루트를 옮길 필요는 없다. comm 사본(공백 경로, 임시 HOME·TMPDIR)에서 `typecheck`는 통과했다. `test`는 913개 통과, 2개 실패였다. 실패한 2개는 `test/probe/fixture.test.ts`가 일부러 `/tmp`에 직접 쓰는 테스트라 차단 정책대로 막힌 것이다. `node_modules` clonefile 복사는 1.7초에 공간이 거의 들지 않았고, 사본을 고쳐도 원본 해시는 그대로였다. **사용자 결정(2026-12-24)**: `/tmp` 차단은 유지하고, 정책 때문에 생긴 실패는 테스트 실패로 그대로 보여 준다. 합격 기준은 "정책과 무관한 테스트는 통과"로 바꿨다. 스크립트는 실패가 모두 사본 밖 경로의 EPERM일 때 합격으로 본다. 이 기준으로 재실측한 결과는 **pass**다. PR2를 진행한다.
  - **판정기 수정 후 재실측(2026-12-24, PR2a 선행)**: 판정 불가(`indeterminate`)·결과 누락(`missing`)도 불합격으로 처리하고, 프로필은 localhost 전체 차단(`(deny network-outbound (remote ip "localhost:*"))`)으로 바꿨다. 실험군이 로컬 서버에 닿은 횟수도 0이어야 한다. HOME 읽기는 스크립트가 만든 HOME 표식 파일로 대조한다. 이 컴퓨터에 없는 비밀 파일(`~/.aws/credentials`)은 시도에서 빼고 `absent`로 남긴다(지난 `pass`는 이 항목이 `indeterminate`인데도 통과했다). 테스트 실패는 vitest JSON 보고서로 테스트마다 원인을 짝짓는다. 오류 문구에 사본 밖 경로 EPERM이나 `connect EPERM`이 있으면 정책 원인이다. 문구가 없으면 그 파일만 **localhost만 연 프로필**로 다시 돌려서, 통과하면 localhost 원인으로 본다. `fetch failed`나 `unreachable`로 오류를 삼키는 코드는 문구에 EPERM이 남지 않아서다(실측 19건). 짝짓지 못한 실패가 하나라도 있으면 불합격이다. 결과는 **pass**: 시도 57개가 모두 기대대로였고, 실패 21개(localhost 19, `/tmp` 2)가 모두 정책 원인과 짝지어졌다. 판정 로직은 `scripts/probe/sandbox.ts`에 있다.
  - 프로필 요점: `(allow default)` 위에 쓰기 `deny "/"` 후 사본·임시 HOME·TMPDIR·`/dev/null`·`/dev/fd` allow, HOME `file-read-data` deny 후 사본·Node 접두사 allow(nvm이면 Node가 HOME 아래), 원격 IP·mDNSResponder deny 후 localhost allow, 4317·잠금 포트만 다시 deny. 메타데이터(`file-read-metadata`)는 막지 않아 HOME 아래 파일 존재 여부는 보인다(realpath가 상위 폴더를 lstat해야 해서).
- 테스트는 AI가 아니라 서버가 돌린다. 구현이 끝난 뒤 사용자가 따로 승인하고, 승인은 `changesHash`와 명령에 묶는다(계획 승인 뒤 scripts가 바뀔 수 있음) — PR2에서 후보 전체·의존성 해시까지로 넓힘, 아래 "PR2 확정").
- 명령은 루트 npm `typecheck`·`test`만 감지한다. 후보의 실제 스크립트 본문과 `pre`·`post` 훅을 화면에 보여 준다. 자유 명령 입력과 npm 외 도구는 뺀다.
- 후보와 분리된 일회용 테스트 사본에서 돌린다(생성물이 후보를 오염시키면 변조로 잡힘).
- `node_modules`는 링크를 보존해 clonefile로 독립 복사하고, 밖을 가리키는 링크는 거부한다. **자동 의존성 설치는 하지 않는다.**
- env 허용 목록, 5분, 출력 1MiB, 동시 1개, 자손까지 종료.
- 표시: 새 `*.test.*`·`*.spec.*`는 "테스트 추가". 기존 테스트의 수정·삭제와 설정·헬퍼·mock·scripts·의존성·lockfile의 변경·추가는 "기준 변경"이라 통과해도 기준 테스트 통과로 치지 않는다.

**PR2 확정(2026-12-24, [PR2 토론 결론](discussions/2026-12-24-p3-pr2.md))**
- 승인은 `changesHash`·명령에 더해 **후보 전체 해시·의존성 해시·격리 정책 버전**에 묶는다. `changesHash`는 바뀐 항목만 덮어 기준·후보를 똑같이 변조하면 못 잡는다. 스크립트 본문·훅·`package.json`·lockfile은 후보 전체 해시가 덮는다.
- `node_modules`는 원본 W에서 복사한다(baseline엔 없음). 원본에 없거나, lockfile과 맞지 않거나, 일치를 확인할 수 없으면 **실행 차단**(사용자 결정). 의존성을 바꾼 후보는 테스트할 수 없고 경고 확인 후 적용만 된다. 설치 적합성은 lockfile로, 승인 뒤 교체는 복사한 모듈 해시로 확인한다. 후보의 새 `.npmrc`는 실행 거부.
- 테스트 사본은 `<root>/checks/<id>/<runId>/{copy,home,tmp}`에 실행마다 만들고 끝나면 지운다. 해시·링크·소유 표시(`<runId>/`, 테스트가 못 쓰는 곳)를 검증한 사본만 실행한다(`prepareWorkspace`와 별도 관문). 잔여물은 재시작 때 정리한다.
- env는 `cliEnv`와 따로 둔다: Node 폴더 + 시스템 PATH, 임시 HOME·TMPDIR·npm 캐시, `CI=1`, npm offline. `NODE_ENV`는 비운다.
- 세션 상태는 `done` 유지(running이면 재시작 때 interrupted가 돼 적용이 막힘). 전역 실행 자리를 점유해 적용·되돌리기·폐기·삭제와 배제하고, 중지 뒤 자손 정리가 끝날 때까지 점유한다. 재시작 때는 끝나지 않은 실행만 `interrupted`로 닫는다 → `markInterrupted`(status만 봄)로는 안 되므로 **시작 기록 + 잠금 뒤 정리 단계**를 새로 둔다(`deletePending`은 건너뜀). 시작 이벤트를 남기면 끝날 때 `session_end`도 다시 남긴다(화면은 마지막 이벤트로 종료 판단).
- 결과: `passed`·`failed`·`timeout`·`output_limit`·`unavailable`·`stopped`·`interrupted`·`signaled`. 정책 차단은 `failed`. 로그는 stdout+stderr 합산 1MiB를 `runs/<id>/candidates/a/checks/`에, 화면은 끝 32KB.
- 기준 변경 판정(경로 NFC+소문자): 새 `*.test.*`·`*.spec.*`는 먼저 "테스트 추가". 기존 테스트 수정·삭제, `package.json`·lockfile·`.npmrc`, `*.config.*`·`tsconfig*.json`·`*.snap`, `test(s)/`·`__tests__/`·`__mocks__/`·`fixtures/`·`scripts/` 하위, 테스트 스크립트가 직접 부르는 파일. 오탐은 받아들이고, 일반 소스 폴더의 헬퍼는 놓칠 수 있다고 화면에 적는다.
- 격리 자가 점검은 **매 실행 직전** 실제 프로필로 허용·차단을 확인한다. 실패·판정 불가면 테스트 실행만 끈다(503).
- **추가 실측이 선행 조건**: 5173(Vite가 `/api/`를 서버로 넘김), unix 소켓, `open`·`launchctl`, 외부 프로세스 signal, 새 세션으로 분리된 자손 종료, 새 env에서 `typecheck`·`test`. **하나라도 막지 못하면 테스트 실행을 보류**한다(사용자 결정). localhost는 포트 구분 없이 전체 차단한다(아래 "PR2a 확정"). 프로필 생성은 `server/`로 옮긴다.
- 미테스트 확인 면제는 감지된 스크립트(`typecheck`·`test`)가 모두 통과하고 기준 변경이 없을 때만이다. **`typecheck`만 통과는 면제 아님**(사용자 결정). 이전에 통과했어도 최신 결과가 실패면 적용 때 별도 확인을 요구한다.
- PR 분할: **2a** 추가 실측·사본·env·실행기·결과 분류(API 없음), **2b** 승인 해시·상태·재시작 처리·API·화면·적용 화면 연동.

**PR2a 확정(2026-12-24, [PR2a 토론 결론](discussions/2026-12-24-p3-pr2a.md))**
- **localhost 전체 차단, 예외 없음.** 바뀐 Vite 포트·별도 프록시·실행 중 새로 연 포트를 일부 포트 차단으로는 못 막는다(SBPL host는 `*`·`localhost`만). `inject` 테스트는 되지만 실제 TCP로 listen·접속하는 테스트는 실패한다 → **수용**(사용자 결정). comm-work의 `test`는 계속 `failed`라 적용 때마다 미테스트 확인이 필요하다.
- 프로필은 `(deny default)`부터 실험하고, Node·npm이 안 돌면 `(allow default)` + 범주별 deny로 바꿔 전체 재검증한다.
- 자손 종료: 그룹 kill + 샌드박스 밖 **C 도우미**(감시자 겸용). 비공개 API `sandbox_check`로 "이 runId의 `home`에 쓸 수 있고 옆은 못 쓰는" 프로세스를 자손으로 보고(가설, 실측 대상) STOP → 시작 시각 대조 → KILL. `자손`·`무관`·`판정 불가`로 나누고 판정 불가가 하나라도 있으면 정리 실패. 서버 파이프가 끊기면 도우미가 정리한다. **C 도우미 실측 허용**(사용자 결정, Xcode 명령줄 도구 필요). 빌드·배포 방식은 PR2a 계획에서 정한다.
- 정리 실패: 실행 자리·사본 유지, 재실행 거부, `passed`여도 통과로 치지 않음. 중지를 다시 누르면 재시도, 재시작 뒤에도 안 되면 테스트 실행만 막는다.
- 의존성: npm lockfile v3만. 설치 경로별 이름·버전·resolved·integrity, 실제 패키지 이름·버전, 후보 `package.json`↔lockfile 루트를 대조한다. 누락은 현재 플랫폼에 해당 없는 `optional`만 허용. `.package-lock.json` 없음·workspaces·link·목록 밖 패키지는 차단. 승인 뒤 교체는 모듈 전체 해시(워커에서 계산, `.vite`·`.cache` 제외)로 잡는다.
- 기록: `checks_start` 이벤트를 저장한 뒤 실행하고(JSON은 로그용), 종료는 `finishRequested(done, [checks_end])`로 한 번에 쓴다(`end()`는 저장 실패 시 세션을 failed로 바꿔 적용을 막으므로 안 씀). 화면은 202를 받으면 SSE를 다시 연다. 재시작 정리는 잠금·기존 정리 뒤 listen 전: `deletePending` 제외 → 잔존 프로세스 종료 → 사본 삭제 → 미종료 runId만 `interrupted`.
- 모듈: `checkDeps`(차단 → 409) · `prepareCheckCopy`(위조 불가 `VerifiedCheckCopy`) · `selfCheck`(실패 → 503) · `runCheck`.
- 실측 판정기 수정이 먼저다: 판정 불가·누락은 불합격, `connect EPERM`도 정책 실패로 세고 실패 테스트별로 원인을 짝짓는다, HOME 임시 표식 파일로 읽기 차단을 대조한다. 실측 순서와 기대값은 토론 결론의 체크리스트. C 도우미나 탈출 경로 실측이 실패하면 PR2a 보류.
- **탈출 경로 실측(2026-12-24, `npx tsx scripts/probe-escape.ts`, 결과 `data/probe/escape-<ts>/result.json`)**: 시도마다 대조군·느슨한 프로필·실제 프로필·원인 대조(실제에서 규칙 하나만 뺌)를 돌린다. 막혀야 하는 시도는 대조군 성공 + 실제 실패 + 원인 대조 성공일 때만 차단으로 인정한다. 원인 대조는 "실행 파일을 못 읽어서 실패"를 걸러 내려는 것이다.
  - **막힘**:
    - TCP: 127.0.0.1의 5173(Vite)·4317·잠금 포트·임의 포트, `::1`, 이 컴퓨터 LAN 주소. 모두 EPERM이고 서버 수신은 0회다.
    - unix 소켓: 원래 `$TMPDIR`·`/tmp`·Docker·mDNSResponder. EPERM.
    - `open -g`·`osascript … launch`: 시험 앱 표식 0개. mach 규칙이 막는다.
    - `launchctl submit`·`bootstrap`·`kill`: 표식과 등록 작업 0개, 시험 작업은 살아 있다. `kill`은 signal 규칙이 막고, `submit`·`bootstrap`은 샌드박스 자체가 막는다.
    - 외부 프로세스 `kill`: EPERM, 프로세스 생존. 내부 자식 `kill`은 된다.
    - 중첩 `sandbox-exec`: `sandbox_apply` EPERM. 샌드박스 자체가 막는다.
  - **프로필에 더한 규칙**:
    - `(deny mach-lookup)` + libinfo만 허용(`com.apple.system.opendirectoryd.libinfo`, Node `os.userInfo`가 씀).
    - `(deny signal)` + `(allow signal (target same-sandbox))`.
    - unix 소켓은 사본·임시 HOME·TMPDIR만 허용한다. 이 규칙은 IP 규칙보다 **앞에** 둔다. 뒤에 두면 TCP까지 막힌다(실측). 허용은 **경로마다 한 줄**로 쓴다. `(remote unix-socket (subpath a) (subpath b))`처럼 여러 개를 넣으면 첫 번째만 적용된다(실측).
    - 이 규칙들을 넣고 `probe-sandbox`를 다시 돌려도 pass였다(typecheck 0, test 실패 21개 모두 정책 원인).
  - **SBPL `localhost`의 범위**: `::1`과 이 컴퓨터 LAN 주소까지 포함한다(실측).
  - **느슨한 프로필의 조건**: `(allow default)`만 있는 프로필은 샌드박스가 없는 것처럼 동작해서, 중첩 `sandbox-exec`까지 된다. 그래서 느슨한 프로필에는 무관한 deny를 하나 둔다.
  - **사용자 결정 2건(2026-12-24)**:
    - ① **`launchctl print gui/$UID`는 수용한다**: 샌드박스 안에서 launchd 상태 읽기가 된다. 바꾸는 조작은 모두 거부된다. 막는 후보 `(deny process-info*)`는 Node까지 깬다. 판정은 `accepted`다.
    - ② **TMPDIR은 짧은 경로를 쓴다**: 저장 루트 아래 TMPDIR(실측 126바이트)은 unix 소켓 경로 한도 104바이트를 넘는다. 거기에 소켓을 만드는 테스트는 EINVAL로 실패해서 정책 원인으로 짝지어지지 않는다. 실행마다 `/private/tmp/comm-XXXXXX`(`mkdtemp`)를 만들고, 그 폴더만 쓰기·소켓을 허용하고, 끝나면 지운다. PR2a의 `<runId>/tmp`는 이 경로로 바꾼다. 소유 표시와 재시작 정리도 이 위치를 같이 봐야 한다(PR2a 계획에서 정함).
  - **최종 재실측**: 두 실측 모두 **pass**다. `probe-escape`는 19개가 blocked·allowed고 1개(`launchctl print`)가 accepted다. 짧은 TMPDIR 소켓은 허용됐다. `probe-sandbox`는 typecheck 0이고, test 실패 21개가 모두 정책 원인이다.
- **C 도우미 실측(2026-12-24, `npx tsx scripts/probe-reap.ts [--deny-default]`, 도우미 `server/execution/check/sbreap.c`, 결과 `data/probe/reap-<ts>/result.json`): pass.** 가설("home 탐침 쓰기 허용 + 옆 탐침 쓰기 거부 = 이 runId의 자손")이 맞았다.
  - 식별: 프로세스 약 700개(root·다른 사용자 포함)를 판정 불가 0건으로 분류했다. 시험 자손 5종(일반 자식, `setsid` + 이중 fork + env 비움 + cwd 변경, node detached 고아, TERM 무시, 계속 자식 생성)은 모두 찾았다. 다른 runId·일반·느슨한 샌드박스 프로세스는 0개였다(대칭 확인 포함).
  - 정리: 그룹 kill + `reap`(STOP → `SSTOP` 확인(못 멈추면 판정 불가) → 분류·시작 시각 재확인 → KILL, 연속 3회 0개) 뒤 잔존 0개, 약 0.2초(5라운드). 오인 종료 0건. 시작 시각이 어긋나면 KILL 대신 CONT로 되돌렸다(시험 플래그로 확인).
  - 탐침 조건: **없는 경로는 샌드박스와 무관하게 항상 거부**다(실측). 그래서 탐침은 도우미가 시작할 때 `O_EXCL|O_NOFOLLOW`로 새로 만들고, 상위 폴더가 실경로인지 확인하고, 라운드마다 lstat inode를 대조한다. home은 테스트가 쓸 수 있다. 탐침을 지우거나 옆 탐침 링크로 바꾸면 자손이 무관으로 보인다. 그래서 바뀌면 판정을 거부한다(종료 4 = 정리 실패). 실측에서 이 공격은 "탐지"나 "바꾸기 전에 전부 정리"로만 끝났다. **PR2a 계획에서 정할 것**: 자손이 탐침을 계속 바꾸면 정리 실패가 반복된다. 이때 실행 자리를 유지하는 기존 규칙으로 충분한지 정한다.
  - 소속 판정의 한계: 소속은 "이 runId home 쓰기 허용 + 옆 거부" 권한으로만 정한다. 같은 권한을 받은 별도 샌드박스도 자손으로 본다. home은 runId마다 새로 만들고 서버만 권한을 준다는 전제다. 실측 스크립트는 식별 검사가 하나라도 실패하면 reap을 돌리지 않는다(Codex 리뷰 반영).
  - 시작 시각: `/bin/ps`는 setuid라 샌드박스 안에서 exec가 거부된다(EPERM). 자손은 PID와 기록 시각만 남기고, 시작 시각은 밖에서 sysctl(`p_starttime`)이나 `ps`로 잰다.
  - 빌드(실측용): 실행 때마다 `clang -O2 -Wall -Wextra -Werror`. 최종 방식(소스 커밋 + 첫 실행 때 빌드 등)은 PR2a 계획에서 정한다. 서버 파이프가 끊기면 정리하는 감시자 동작은 이번 실측에 없다(PR2a 구현·완료 기준).
- **`(deny default)` 실측(2026-12-24, 세 스크립트의 `--deny-default`): pass.** 바탕은 `(deny default)` + 범주 허용이다(process-fork·exec, file-read·write·ioctl, sysctl-read, ipc-posix-shm, network-outbound·bind·inbound, mach-lookup, signal). 경로와 대상 제한은 기존 규칙이 그대로 덮는다(`scripts/probe/sandbox.ts` `DENY_DEFAULT_BASE`). Node·npm이 돌고, `probe-sandbox`는 typecheck 0, test 실패 21개가 모두 정책 원인이다. `network-bind`·`network-inbound`가 없으면 테스트의 listen이 EPERM으로 깨진다. 이 바탕은 `lsopen`도 막는다. 그래서 `probe-escape`의 `open`·`osascript` 원인 대조(mach 규칙 제거)에만 `(allow lsopen)`을 넣어 mach 규칙 단독 효과를 확인했다. 결과는 20개 중 19개가 blocked·allowed, 1개(`launchctl print`)가 accepted다. 도우미 실측도 두 프로필에서 같다. **어느 바탕을 쓸지는 PR2a 계획에서 정한다**(권고: `(deny default)`, 범주 밖 연산이 기본으로 막힌다).
- **PR2a 계획 결정·구현(2026-12-24, [계획](superpowers/plans/2026-12-24-p3-pr2a-check-runner.md), `server/execution/check/`)**
  - 바탕은 `(deny default)`(`checkProfile`)다. 격리 정책 버전은 `CHECK_POLICY_VERSION`이고, 프로필·env·도우미를 바꾸면 올린다.
  - 도우미는 소스(`sbreap.c`)만 커밋한다. 첫 사용 때 `<root>/bin/sbreap-<소스 sha256 16자>`로 `xcrun clang` 빌드하고, 일반 파일·내 소유·0700일 때만 실행한다. 모드는 `scan`·`reap`·`watch`다. `watch`는 `"reap\n"`이나 stdin EOF가 오면 탐침을 다시 만들고 reap한다.
  - 탐침을 계속 바꿔치기하는 경우는 기존 규칙(정리 실패 → 자리·사본 유지)으로 충분하다.
  - runDir은 `<root>/checks/<id>/<runId>`이고, 짧은 tmp 경로는 runDir의 `.comm-check`에 기록한다. tmp는 이름 형식·폴더·내 소유를 확인한 뒤에만 지운다.
  - 후보 최상위에 `node_modules`가 있으면 사본을 거부한다(원본 모듈 해시 대조를 우회하므로).
  - PR2b로 넘긴 것: `checks_start`·`checks_end` 저장, 승인 해시(`candidateHashOf`·`depsHash`·`CHECK_POLICY_VERSION`), 실행 자리, API·화면, 서버 시작 때 `reapStaleChecks` 연결, `interrupted` 표시, 화면에 스크립트 본문·`pre`·`post` 훅 표시(`VerifiedCheckCopy.scriptBody`·`hooks`).
- **PR2b 결정·구현(2026-12-24, `feat/p3-pr2b`)**
  - **사용자 결정 2건**:
    - ① 미테스트 면제는 적용 미리보기·적용 때마다 의존성 해시를 **다시 계산**해 판정한다. 테스트 뒤 `npm install`로 바뀐 의존성도 잡는다(워커 해시라 몇 초 걸림).
    - ② 재시작 정리에 실패하면 다음 재시작까지 테스트 실행만 **전역으로** 막는다(메모리, 503). 남은 프로세스가 어느 실행 것인지 확실하지 않아서다. 그 세션은 삭제도 거부한다(409).
  - `checkHash = sha256(changesHash, 후보 전체 해시, depsHash, CHECK_POLICY_VERSION, script)`(`server/execution/check/status.ts`). 미리보기마다 계산하고 시작할 때 다시 계산해 대조한다(다르면 409).
  - 기록: `checks_start`는 done 세션에 `append`로 남긴다(reopen 안 함). 끝은 `finishRequested(done, [checks_end])`다. 화면은 `checks_start`를 보면 진행 중으로 보이고 `session_end`로 닫는다.
  - 순서(`SessionManager.startCheck`): 자리 → 상태(적용한 세션·변조·전역 차단) → 의존성(409 + reasons) → 해시 대조 → 사본 → 자가 점검(503) → `checks_start` → 202 → 백그라운드 `runCheck`.
  - 정리 실패(`cleanup.ok=false`): `checks_end.cleanupOk=false`를 남기고 자리·사본을 쥔다(`heldCheck`). `/stop`은 abort 대신 `reapCheckRun`으로 다시 정리하고, 성공하면 자리를 놓는다. 서버 종료 중이면 자리를 놓고 재시작 정리에 맡긴다.
  - 재시작: `main.ts`가 잠금·`markInterrupted` 뒤, listen 전에 `recoverChecks`를 부른다. 실행 세션 루트마다 `reapStaleChecks`(`deletePending` 제외)를 돌리고, 끝나지 않은 runId는 `checks_end{outcome: interrupted}`로 닫는다.
  - 면제: 감지한 스크립트(typecheck·test)가 **모두** 이 변경의 최신 결과로 `passed` + `cleanupOk` + 지금 `checkHash` 일치이고 기준 변경이 없을 때만 `untested=false`다. 최신 결과가 실패(`failed`·`timeout`·`output_limit`·`signaled`)면 `confirmFailedChecks`를 따로 받는다.
  - 기준 변경 중 "스크립트가 부르는 파일"은 본문·훅을 공백·셸 기호로 자른 토큰과 바뀐 경로의 일치로만 본다(일반 소스 헬퍼는 놓칠 수 있음, 화면에 표시).
  - 미룬 minor 포함:
    - M5: `node_modules`·`@scope`가 링크이거나 폴더가 아니면 예외 대신 차단 사유로 돌린다. 1-A가 미리보기마다 `checkDeps`를 불러 이게 없으면 500이었다.
    - M6: `realish`·원본을 `realpathSync.native`로 바꿔 저장 루트를 디스크 표기로 맞춘다. 대소문자가 다르면 프로필 subpath·소유 표시가 어긋나, 2-A에서 매 재시작 전역 차단이 굳는다.
    - M4: 상대 링크 문자열 검사를 없애고 사본 실경로 검사 하나로 판정한다.
    - M7: `runCheck`가 사본을 쓰면 등록을 지운다(재사용 거부).
- PR3 메모(해결, 2026-12-28): 정책 차단 실패도 `failed`라 PR3 대상이 된다. → 수정은 허용하고 화면 경고 + 구현자 지침으로 다룬다(§6.1 결정 1).

### 6.1 수정 1회 (P3 PR3)

- 테스트가 0이 아닌 코드로 끝났을 때만 사용자 요청으로 1회 한다. 시간 초과·출력 초과·실행 불가는 대상이 아니다.
- 출력 끝 32KB를 구현자에게 전달한다.
- 후보 `a`를 보존하고 새 후보 `b`에서 고치며, 사본 검증 관문을 다시 거친다. `b`가 실패해도 `a`를 쓸 수 있다. 재시작 뒤에도 2회째는 거부한다.
- 새 `changesHash`로 재검토하고 테스트도 다시 승인받는다(이전 리뷰·테스트·승인은 무효).
- **사용자 결정(2026-12-28)**:
  1. `policyHint` = 허용 + 경고 + 지침. 실패 출력 끝에 `EPERM`·`Operation not permitted`가 있으면 `checks_end.policyHint: true`(`policyHintOf`). 수정은 막지 않고 화면에 "격리 정책 때문일 수 있음"을 띄우며, 구현자 프롬프트에 "샌드박스 차단은 코드 결함이 아님, 테스트를 건너뛰거나 격리를 우회하지 말 것"을 넣는다(우회하면 기준 변경으로 잡힌다).
  2. `b`는 `a` 사본에서 복사하고 원본 W와 무관하다. W가 바뀌었어도 막지 않고 `sourceWarning`만 표시한다. 원본 충돌은 적용 때 W/B/C로 판정한다.
  3. 상태는 `done` 유지 + `fix_start`/`fix_end` 이벤트. 재시작 때 열린 `fix_start`는 `fix_end{outcome:"interrupted"}`로 닫는다(`recoverFixes`). 2회째는 `fix_start`가 있는지로 거부한다(결과가 실패·중지·중단이어도, 재시작 뒤에도).
  4. 후보 선택 = 화면 a/b 탭 + API `candidate`. 생략하면 최신 온전한 후보(`b`가 고정됐고 부분이 아니고 `a`와 `changesHash`가 다르면 `b`, 아니면 `a`, `defaultCandidate`). 수정이 아무것도 안 바꿔 `b` = `a`면 기본은 `a`이고 화면은 "변경 없이 끝남" 경고를 보인다. 되돌리기는 journal의 후보를 쓴다.
- 구현 요점:
  - 대상(`fixTargets`): 후보 `a`·이 `changesHash`의 최신 결과 중 `failed` + 0이 아닌 숫자 `exitCode` + `cleanupOk`. 출력은 실패 스크립트 로그 끝 합계 32KB(`TAIL_BYTES`, 2개면 16KB씩, `readLogTail`)다. 로그를 못 읽으면 안내 문구로 대신하고 막지 않는다.
  - 관문 `prepareFixWorkspace`: 계획 해시·저장 루트 재검사 → `a` 재스캔 `changesHash` 대조 → `b` 폴더 새로 생성(있으면 EEXIST) → 소유 표시를 뺀 `a` 항목 복사 → 소유 표시 `{id, candidate:"b"}` → `b` 재스캔 대조 → `VerifiedWorkspace` 등록. 실패하면 `b`만 지운다.
  - 흐름 `runFix`: 라운드 4 수정, 5 재검토(`ROUND.fix`·`fixReview`), `phase fixing`. 항상 `{status:"done"}`을 돌려주고 예외는 `fix_end{failed, error}`로 남긴다. 실패·중지여도 마지막에 `phase apply_approval`을 낸다(`a`는 그대로 적용 가능). `fix_start`는 호출자(`SessionManager.startFix`)가 남긴다.
  - 수정 실행 중 저장이 실패해도 세션은 `done`으로 닫는다(`launch`·`end()`가 `run.fix`면 done). failed로 두면 `applyContext`(status === done)가 `a`까지 막는다. 이때 `fix_end`가 디스크에 없을 수 있어 화면은 `session_end`가 오면 열린 수정 표시를 지우고, 재시작 때 `recoverFixes`가 닫는다.
  - 원본에 적용한 세션(journal이 있고 `reverted`가 아님)은 수정을 거부한다. `a`를 적용한 상태에서 `b` 적용은 409이고 되돌린 뒤에는 된다.
  - 후보별 이벤트(`changes_ready`·`review_end`·`checks_*`)는 항상 `candidate`로 거른다. `a`의 리뷰·테스트 결과는 `b`에 넘어가지 않는다(`b`의 `changesHash`가 `a`와 같아도).
- 뺀 것: `b`에서 다시 수정(2회째), `a`·`b` diff 비교 화면, 구현자 CLI 세션 이어받기(`buildRoleInput`이 resumeId를 거부, 새 턴으로 충분), 타임아웃·출력 초과 실패의 수정, 자동 재테스트.

## 7. 실패·정리

| 상황 | 처리 |
|---|---|
| 구현 실패·중지 | 프로세스 그룹 종료(기존 `kill(-pid)`), 사본 보존, 부분 diff |
| 리뷰 실패 | 리뷰 없이 diff는 보여 주되 "리뷰 없음" 표시 |
| 폐기 | 사본 삭제(소유 표시 확인 후). 산출물(`plan.md`, `changes.patch`)은 남긴다 |
| 적용 중 서버 종료 | 재시작 때 실제 해시로 파일별 상태만 표시, 자동 복원 없음. 미완료 journal이 있으면 세션 삭제 거부 (§5) |
| 적용 완료 | 사본은 남기고, 정리 버튼 또는 N일 후 정리 후보로 표시 |
| 정리 실패 | 경로·이유를 표시한다. 자동 반복 삭제는 하지 않는다 |

## 8. API·SSE (P2 확정, 2026-12-23)

기존 경로 규칙(`/api/sessions/:id/...`)을 따른다. **후보 인자(P3 PR3)**: `GET changes`·`apply/preview`·`checks/preview`는 query `?candidate=`, `POST apply`·`checks`는 body `candidate`. `"a" | "b"`만 받고(그 밖은 400), 생략하면 기본 후보(§6.1 결정 4)다. `b`가 생긴 뒤 옛 화면이 `a`의 `changesHash`로 candidate 없이 적용하면 changesHash 불일치 409(새로고침 안내)다. 단 `b`가 `a`와 같으면 해시가 같아 409가 나지 않는다(기본 후보도 `a`이고 내용이 같아 무해). 세부 상태 전이는 [P2 PR2 계획](superpowers/plans/2026-12-22-p2-execution-flow.md) §2.

| 메서드·경로 | 용도·오류 |
|---|---|
| `POST /api/sessions` `{ mode: "execute", requirement, projectDir, implementer, reviewer, fromSessionId? }` | 계획 단계 시작 → `awaiting_approval`. 400: 요구사항·결론 둘 다 없음, 4000자 초과, 폴더 아님, 저장 루트 겹침, **세션 기록 폴더가 원본 안(comm 자신)**, 구현자가 Claude CLI가 아님, 검토자가 CLI가 아님, 결론 없는 토론. `writable`은 읽지 않는다 |
| `POST /api/sessions/:id/plan/approve` `{ planHash, baselineHash }` | 요청 해시를 계획 때 저장값과 대조한 뒤 재계산해 구현 시작. 409: 해시 불일치(바뀐 원본의 최신 해시를 보내도)(`paths` = 바뀐 원본 경로), 승인 대기 아님, 이미 승인, 실행 중·삭제 중. 500: 승인 저장 실패(대기 상태 복원) |
| `POST /api/sessions/:id/plan/reject` | `phase discarded` + `stopped` |
| `POST /api/sessions/:id/plan/replan` | 저장된 입력(`meta.execution.requirement`·`conclusion`)으로 새 세션을 만든 뒤 기존 계획 거부 → `{id}`. 생성 실패면 기존은 승인 대기 그대로. 끝난 세션(중단·실패·중지·완료)은 기존 기록을 그대로 두고 새 세션만 만든다 |
| `GET /api/sessions/:id/changes` | `ChangesView`: 파일별 diff·계획 밖 표시, `tampered`(기준 스냅샷·사본 재스캔), 리뷰 상태 `ok`·`partial`(부분 리뷰: diff가 검토 상한에서 잘림)·`none`(리뷰 없음)·`invalid`(리뷰 무효)·`unstructured`(구조화 실패), `patchSkipped`(`changes.patch`에 넣지 못한 변경의 `{ path, reason }[]`, 옛 기록엔 없음), `sourceWarning`, `discarded`. 고정 전에 끝났으면 404 |
| `GET /api/sessions/:id/apply/preview` | 쓰기 없이 판정 → `ApplyPreview { changesHash, conflicts: {path, reason}[], files: {path, action: write·delete·mkdir·rmdir·skip, unreviewed?, outOfPlan}[], untested: boolean, failedChecks }`. conflicts의 `path: ""`는 전체 사유(사본 변조·원본 폴더). 404: 세션 없음. 409: 실행 세션 아님·끝나지 않음·부분 구현·폐기·고정 전 |
| `POST /api/sessions/:id/apply` `{ changesHash, confirmOutOfPlan?, confirmUntested?, confirmFailedChecks? }` (PR2b: `untested`일 때만 confirmUntested, 최신 실패면 confirmFailedChecks) | 원본 적용 (판정·절차 §5) → `{ applied, skipped }`. 400: changesHash 없음, 미테스트 확인 없음, 계획 밖 변경이 있는데 확인 없음. 409: `{ error, conflicts }` 사전 충돌·사본 변조(쓰기 0회, 기록 없음), changesHash 불일치, 이미 적용(journal `done`), 끝나지 않은 journal(`started`·`reverting`), 진행 중·삭제 중. 500: `{ error, path }` 쓰는 중 멈춤(원본 일부가 바뀌었을 수 있음, `apply_end ok:false` 기록, 되돌리기 안내) |
| `POST /api/sessions/:id/revert` `{ startedAt }` (P3 PR3: 화면이 본 `ChangesView.apply.startedAt`) | 이번에 쓴 파일 중 아직 C인 것만 B로 → `{ restored, kept: {path, reason}[], baselineTampered: string[] }`. 다시 실행해도 결과가 같다. 400: startedAt 없음. 409: 적용 기록 없음·이미 되돌림·진행 중, **지금 journal의 startedAt과 다름**(다른 탭에서 되돌리고 다른 후보를 적용한 뒤의 옛 요청이 그 적용을 지우지 않게) |
| `DELETE /api/sessions/:id` (추가 규칙) | journal이 `started`·`reverting`이면 409(복구 자료 보호) |
| `GET /api/sessions/:id/checks/preview` | (P3 PR2b) `ChecksPreview { scripts: {script, body, pre?, post?, checkHash?}[], deps, added, baselineChanged, latest, untested, failedChecks, limits, blocked?, fix? }`. 의존성이 막히면 `checkHash` 없음. `fix: { eligible, reason?, scripts, policyHint }`는 후보 `a`일 때만(P3 PR3). 404 없음, 409 상태 |
| `POST /api/sessions/:id/checks` `{ script, checkHash }` | (P3 PR2b) 비동기 시작 → 202 `{ runId }`. 400 입력, 404 없음, 409 상태·해시 충돌·의존성 차단(`reasons`)·사본 거부·적용한 세션·진행 중·삭제 중, 503 격리 자가 점검 실패·재시작 정리 실패·macOS 아님. 중지는 기존 `/stop`(정리 실패로 쥔 자리면 정리 재시도) |
| `GET /api/sessions/:id/checks/:runId/log` | (P3 PR2b) `{ size, truncated, text }` 끝 32KB. 로그 위치는 그 runId `checks_start.candidate`를 따른다. 404: 그 세션의 `checks_start`에 없는 runId·로그 없음 |
| `POST /api/sessions/:id/fix` `{ changesHash, runIds }` | (P3 PR3) 후보 `a`의 테스트 실패를 `b`에서 1회 수정 → 202 `{ id }`(화면은 SSE를 다시 연다). `runIds`는 미리보기 `ChecksPreview.fix.runIds`(확인 화면에 보인 실패 실행) 그대로. 400: changesHash·runIds 없음. 409: 이미 수정함(`fix_start` 있음), changesHash 불일치, **runIds가 지금 대상과 다름**(확인 뒤 다른 탭에서 재실행), 대상 없음(timeout 등·정리 실패), 사본 변조, 원본에 적용함(되돌리기 전), 진행 중·삭제 중 |
| `POST /api/sessions/:id/discard` | 사본만 삭제(소유 표시 확인), `runs/<id>` 보존. 409: 진행 중·승인 대기·이미 폐기. 500: 소유 표시 불일치(경로 표시) |

정책·상태 예외(`StaleApprovalError`·`PolicyError`·`CandidateRejectedError`·`InvalidTransitionError`·`ExecStateError`)는 409다. 실행 세션에 후속 질문·재시도는 409, 결론 요청·지시·다음 라운드는 거부한다.

SSE 이벤트(`SessionEvent`에 추가). 발언은 기존 `turn_start`·`turn_end`(라운드 1 계획, 2 구현, 3 검토, P3 PR3: 4 수정, 5 재검토)를 쓴다.
- `session_start { …, mode: "execute" }` (participants = [구현자 proposer, 검토자 critic], referenceDir = 원본)
- `phase { phase }`
- `plan_ready { planHash, baselineHash, fileCount, byteCount, excluded, missingSections, expectedFiles }`
- `approved { planHash, baselineHash }`
- `workspace_ready { candidate, fileCount }`
- `changes_ready { candidate, changesHash, added, modified, deleted, outOfPlan, partial?, sourceWarning? }`
- `review_end { candidate, changesHash, ok, text?, partial? }`
- `apply_end { candidate, changesHash, ok, applied?, skipped?, error?, path? }` (P3 PR1, ok false = 쓰는 중 멈춤)
- `revert_end { candidate, restored, kept, baselineTampered }` (P3 PR1)
- `checks_start { runId, candidate, changesHash, checkHash, script }` (P3 PR2b, done 세션에 append)
- `checks_end { runId, candidate, changesHash, checkHash, script, outcome, exitCode?, signal?, durationMs, outputBytes, truncated, baselineChanged[], cleanupOk, detail?, policyHint? }` (P3 PR2b, `policyHint: true`는 PR3: `failed`이고 출력 끝에 `EPERM`·`Operation not permitted`)
- `fix_start { candidate: "b", from: "a", fromChangesHash, scripts, runIds, policyHint }` (P3 PR3, done 세션에 append)
- `fix_end { candidate: "b", outcome: done·failed·stopped·interrupted, changesHash?, error? }` (P3 PR3, `changesHash`는 `b`를 고정했을 때만, interrupted는 재시작 정리)
- `ChangesView.apply?: { state: started·done·reverting·reverted, candidate, startedAt(되돌리기 요청 표식), files: {path, now: applied·base·changed·unknown}[] }`: journal 파일 목록 + 지금 원본 해시 판정(재시작 뒤 표시, 자동 복원 없음)

외부 기록: `<root>/runs/<id>/{plan.md, integrity.json, baseline/, apply-journal.json, candidates/a/{changes.json, changes.patch, review.md, checks/<runId>.log}, candidates/b/…}`(`b`는 P3 PR3 수정 1회), 사본 `<root>/workspaces/<id>/a/`·`<root>/workspaces/<id>/b/`. 폐기·삭제는 두 후보 사본을 모두 지운다. 세션 `meta.execution.root`로 연결한다(실행 id = 세션 id). 세션 삭제는 사본(소유 표시 확인)과 `runs/<id>`, 테스트 사본 `<root>/checks/<id>/`(P3 PR2)를 지운다. 사본을 못 지우면(소유 표시 불일치·권한) 세션·실행 기록·`deletePending`을 남기고 경로·이유를 돌려준다(500). 사용자가 폴더를 치운 뒤 다시 삭제한다.

`changes.patch`는 프로젝트 루트에서 `git apply`로 적용한다(프로젝트가 git 저장소의 하위 폴더면 저장소 루트에서 `git apply --directory=<하위 폴더>`). 바이너리·크기 초과·빈 폴더·폴더 권한·파일↔폴더 변경, 원본의 복사 제외 파일과 겹치는 추가, `.git` 안 경로는 빠지고, git이 표현할 수 없는 파일 권한은 내용만 들어간다. 모두 `changes.json`의 `patchSkipped`와 화면에 이유가 남는다. 넣을 변경이 없으면 0바이트다.

종료는 기존처럼 `session_end`를 `store.finish`가 저장하고, SessionManager가 저장 성공 뒤 전파한다. `planRetry`·`restoreHistory`는 실행 세션에 쓰지 않는다(재시도·후속 질문 거부).
