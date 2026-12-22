# 아키텍처 계획

- 작성: 2026-12-21. Claude 분석 + Codex 독립 분석·교차 검토 반영. 근거는 저장소 코드(`a0f5b63` 기준)다.
- 원칙: 지금 구조(TypeScript · Fastify · React · SSE · 단일 Node 서버)를 유지하고, 기능을 실제로 만들 때 필요한 만큼만 나눈다.

## 1. 현재 구조

```mermaid
flowchart TD
    UI[React UI<br/>web/App.tsx, sessionView.ts] -->|HTTP| API[Fastify<br/>server/http.ts]
    API --> SM[SessionManager<br/>실행 자리 1개, 저장 순서, SSE 구독]
    SM --> RS[runSession<br/>라운드·합의·결론·재시도]
    SM --> ST[SessionStore<br/>세션별 JSON + result.md]
    RS --> AD[AgentAdapter]
    AD --> CC[ClaudeCliAgent]
    AD --> CX[CodexCliAgent]
    AD --> OA[OpenAICompatAgent]
    CC & CX --> RC[runCli → spawnJsonl<br/>detached 프로세스 그룹]
    SM -->|SSE 리플레이 + 진행 중 발언| UI
    REG[AgentRegistry<br/>agents.json + data/agents.json] --> SM
```

| 구성 요소 | 책임 | 파일 |
|---|---|---|
| HTTP | 세션 생성·조회·중지·결론 요청·후속·재시도, 에이전트 관리, Host/Origin 검사 | `server/http.ts` |
| SessionManager | 실행 자리 1개(`BusyError`), 이벤트 저장 → 전파 순서, 진행 중 발언 하나(`partial`) 복원 | `server/sessionManager.ts` |
| runSession | 순차 발언, 합의 표시 판정, 결론 작성자 1명, resume 발언이 일반 오류로 실패하면 전체 기록 폴백 1회(fatal·timeout·중지는 제외) | `server/orchestrator/runSession.ts` |
| 재시도 계획 | 마지막 구간의 이벤트로 재개 위치 계산: 결론 단계면 결론만, 아니면 "첫 미완료 참가자 인덱스"부터 | `server/orchestrator/retry.ts` |
| 어댑터 | CLI 인자·권한, JSONL → `AgentEvent` 매핑 | `server/agents/*.ts` |
| 저장 | 세션 JSON 전체를 임시 파일 → rename으로 원자 교체 | `server/store/sessionStore.ts` |
| 권한 실측 | 실제 CLI로 구현자 권한·MCP 격리를 판정 | `scripts/probe-perms.ts`, `scripts/probe/` |

실행 모드를 위한 준비는 일부 끝났다. `Mode = "discuss" | "execute"`(`server/types.ts:2`), `AgentRunInput.writable`, 구현자 CLI 인자(`CODEX_WRITE_CONFIG`, Claude `acceptEdits`), 권한 실측이 있다. 하지만 `runSession`은 `mode: "discuss"`만 넘기고, 대결 화면(`web/components/DuelForm.tsx`)은 과제·폴더·참가자 입력 폼과 "분석/코드" 선택까지 있고, 코드 선택과 실제 실행은 비활성이다.

## 2. 기술 부채와 위험

우선순위 순서다. P0는 **지금 배포된 토론 모드**의 위험이다. (2026-12-21: P0 1~3은 해결. 권한 프로필·이미지 도구 비활성·env 허용 목록, 홈 밖 읽기는 한계로 남음 → CHANGELOG)

1. **[P0] Codex 참고 폴더 모드의 읽기 범위가 강제되지 않는다.** 참고 폴더가 있으면 셸을 켜고(`server/agents/codexCli.ts`), read-only 샌드박스는 읽기를 막지 않는다(CLAUDE.md Gotcha). 그래서 CLI 프로세스가 읽을 수 있는 참고 폴더 밖 파일을 읽을 수 있다. 프롬프트로만 막고 있다. 권한 프로필 등으로 막을 수 있는지는 **미확인**이다.
2. **[P0] CLI가 서버 환경변수를 통째로 상속한다.** `server/agents/jsonl.ts`와 `server/agents/status.ts`의 `spawn`에 `env`가 없다. 모델이 자식 명령으로 그 값을 읽을 수 있는지는 CLI별 실측이 필요하다.
3. **[P0] Codex `view_image`·`image_generation`을 명시적으로 끄지 않는다.** hex/claude-council은 끈다. comm에서 실제 노출 여부는 **미확인**이다.
4. **[P1] 순차 실행 가정이 서버·UI에 퍼져 있다.** 진행 중 발언 하나(`sessionManager.ts` `partial`), 재접속 복원도 하나, 새 발언이 시작되면 다른 참가자를 idle로 돌림(`web/sessionView.ts`), 재시도는 "첫 미완료 인덱스"부터 재개(`retry.ts`). 병렬 독립 1라운드는 `Promise.all` 한 줄로 안 된다. 예를 들어 B가 먼저 끝나고 A가 실패하면, 지금 재시도는 B까지 다시 돌릴 수 있다.
5. **[P1] 발언 실행 로직이 토론에 묶여 있다.** 타임아웃·취소·스트리밍 전달·resume 폴백·resumeId 저장이 `runSession` 안에 있다. 실행·리뷰에서도 필요한데, 쓰기 작업에 "실패하면 전체 기록으로 1회 자동 재실행"을 그대로 쓰면 이미 고친 파일을 다시 고친다. 실행기를 공통으로 빼고, 재시도 정책은 역할별로 나눠야 한다.
6. **[P1] "전원 합의"가 "같은 최종안에 합의"를 보장하지 않는다.** 순차 라운드의 첫 발언자는 마지막 발언자의 최신 수정안을 아직 못 봤다. 토론 종료 조건으로는 충분하지만, 실행 계획 승인 화면에는 미해결 쟁점과 사용자 결정 사항을 따로 보여 줘야 한다.
7. **[P2] `SessionStore.create`가 디스크 저장 전에 캐시를 바꾼다**(`sessionStore.ts` `create`). CLAUDE.md의 "캐시는 저장 성공 후에만" 규칙과 어긋난다. 생성 실패 시 캐시에만 남을 수 있다. 사용자에게 보이는 시나리오는 미확인이다. 회귀 테스트와 함께 작게 고친다.
8. **[P2] 문서 표현 혼동**: 저장은 JSONL이 아니라 세션별 JSON이다(JSONL은 CLI 출력 형식). README 사용법도 고정 라운드 중심이라 합의·무제한·재시도·로컬 LLM이 덜 반영돼 있다.

## 3. 권장 구조

범용 워크플로·DAG 엔진, 플러그인 시스템, 작업 큐 서버는 만들지 않는다. **고정된 흐름 세 개를 함수 세 개로** 둔다.

```text
server/
  agents/                 (그대로) 어댑터, runCli, jsonl
  agents/env.ts           [P0] CLI 환경변수 허용 목록 (jsonl.ts·status.ts 공통)
  orchestrator/
    runTurn.ts            [P1] 발언 1회 실행: 타임아웃·취소·스트리밍·resume 폴백 정책 주입
    runSession.ts         (토론) runTurn 사용, 독립 1라운드 옵션
    runExecution.ts       [P2] 구현자 1 + 검토자 1
    runDuel.ts            [P4] 후보 2개 = runExecution 구성요소 재사용
  execution/              [P2~]
    policy.ts             역할 → 어댑터 입력(cwd·쓰기·참고 폴더) 생성·검증
    workspace.ts          작업 사본 생성·소유 확인·정리
    changes.ts            기준 해시 목록, diff, 충돌 판정, 적용·적용 기록
    checks.ts             [P3] 승인된 빌드·테스트 실행
```

괄호 안 단계가 오기 전에는 그 파일을 만들지 않는다.

**공통으로 빼는 것**: 발언 실행(타임아웃·취소·프로세스 정리), 동시 실행 제한, 역할 → 권한 변환, 작업 공간 수명, 이벤트 저장 → SSE.
**모드별로 두는 것**: 토론 순서·합의 판정, 실행 계획 구성, 대결 후보 공개 시점, 교차 리뷰 순서, 재시도 조건.

## 4. 모드별 상태 머신

세션 레코드의 `status`(running/done/failed/stopped/interrupted)는 그대로 둔다. 모드별 단계는 이벤트로 기록하고 UI가 마지막 단계 이벤트로 그린다. 지금 `summary_start`·`followup_start`·`retry_start`와 같은 방식이다.

### 토론

```mermaid
stateDiagram-v2
    [*] --> independent: 독립 1라운드 옵션
    [*] --> rounds: 기존 순차
    independent --> rounds: 전원 완료 후 공개
    rounds --> summary: 상한·합의·사용자 결론 요청
    summary --> done
    done --> rounds: 후속 질문
    rounds --> failed: 발언 실패
    failed --> rounds: 재시도
```

- 독립성과 병렬성은 별개다. 동시 실행 1이어도 독립 1라운드가 가능해야 한다. 1라운드가 끝나기 전에는 상대 발언을 어떤 프롬프트에도 넣지 않는다(재시도 폴백 프롬프트 포함).
- 1라운드 재시도는 "끝나지 않은 참가자 집합"으로 한다(인덱스가 아님).
- 1라운드 동안 UI는 참가자별 진행 상태를 동시에 보여 준다(`partial`을 슬롯별 맵으로).

### 실행

```mermaid
stateDiagram-v2
    [*] --> planning
    planning --> plan_approval
    plan_approval --> preparing: 사용자 승인
    plan_approval --> discarded: 거부
    preparing --> implementing: 작업 사본 생성
    implementing --> reviewing
    reviewing --> apply_approval: Diff 확정
    apply_approval --> applying: 사용자 승인 (Diff 해시 일치)
    apply_approval --> discarded
    applying --> applied
    applying --> conflict: 원본 변경 감지
    implementing --> failed
    failed --> apply_approval: 부분 Diff 검토
```

- 계획 승인과 적용 승인은 별개다. 상태를 바꾸는 건 사용자의 HTTP 요청뿐이다. 모델 출력에 있는 "승인" 문구로는 상태가 바뀌지 않는다.
- P2에서는 `apply_approval`까지만 만든다(Diff 보기·다운로드). 원본 적용(`applying`)은 P3.

### 대결

```mermaid
stateDiagram-v2
    [*] --> shared_plan: 요구사항·평가 기준 확정
    shared_plan --> baseline: 기준 스냅샷 고정
    baseline --> implementing_n: 후보별 독립 사본·세션
    implementing_n --> frozen: 후보 결과 고정
    frozen --> checks: 같은 테스트
    checks --> cross_review: 고정 후 상대 결과 공개
    cross_review --> compare
    compare --> select: 블라인드 옵션
    select --> apply_approval: 후보 1개 선택
    select --> discarded: 모두 폐기
```

## 5. 데이터 구조

- **세션 JSON 유지**: SQLite·JSONL 이벤트 소싱으로 바꾸지 않는다. 세션이 수십 개 수준이고 단일 사용자·단일 실행이라 병목 근거가 없다. 전문 검색이 필요해지거나 쓰기 비용이 측정되면 그때 검토한다.
- 새 필드는 모두 선택값으로 둔다. `SessionMeta.mode`가 없으면 `discuss`로 읽고, 기존 파일은 일괄 변환하지 않는다.
- 큰 산출물(diff·테스트 로그)은 세션 JSON에 넣지 않는다.

```text
comm/data/
  sessions/<id>.json, <id>.result.md        토론 기록 (그대로)

<외부 루트>/  기본 ~/Library/Application Support/comm/execution (COMM_EXEC_ROOT)
  runs/<id>/                                [P2~] 실행 기록 (원본·comm과 겹치면 거부)
    plan.md                                 승인된 계획
    integrity.json                          원본 전체 목록·해시 (제외 파일은 경로·해시·모드만)
    baseline/                               기준 스냅샷 (복사 대상 내용)
    candidates/<candidate>/changes.patch, review.md
    candidates/<candidate>/checks.log       [P3] 크기 상한
    apply-journal.json                      [P3] 적용 기록(복구용)
  workspaces/<id>/<candidate>/              작업 사본 (comm 소유 표시 파일 포함)
  probe/                                    실측 픽스처·결과
```

새 이벤트 후보(이름은 구현 때 확정): `phase`(단계 전환), `workspace_ready`, `changes_ready`(diff 해시·통계), `checks_end`, `apply_end`. CLAUDE.md 규칙대로 새 종료 경로는 `store.finish`를 거치고, 새 구간 이벤트를 만들면 `planRetry`·`restoreHistory`도 같이 맞춘다.

## 6. 동시 실행과 자원 (M1 16GB)

| 대상 | 기본 상한 |
|---|---:|
| 활성 세션 | 1 (지금처럼) |
| 독립 분석·리뷰 CLI | 2 |
| 구현 CLI | 1 (대결은 후보 수만큼, 상한 2) |
| 빌드·테스트 | 1 |
| 로컬 LLM | 1 |

실제 메모리·시간은 측정 전이다. 상한은 설정으로 1~2 사이에서 고르게 하고, 측정 후 조정한다. 실행 중 작업은 `Map<taskId, { role, slotId, candidate?, abort, partial }>`로 관리한다. 이벤트 저장 순서는 기존 `run.pipe` 체인을 유지한다.

## 7. 권한 정책

### 역할별 목표 정책

"강제"는 CLI·OS가 막는 것이고, "프롬프트"는 지시에만 의존하는 것이다. **아직 실측하지 않은 칸은 보장으로 쓰지 않는다.**

| 역할 | 원본 읽기 | 원본 쓰기 | 사본 쓰기 | 셸 | 도구 네트워크 | 사용자 MCP·플러그인·훅 | 환경변수 |
|---|---|---|---|---|---|---|---|
| 토론자 | 참고 폴더만 (Claude 강제 / Codex **프롬프트**) | 금지 (강제) | — | Claude 없음 / Codex 참고 폴더 있을 때만 | 웹 검색·페이지 읽기(Claude `WebFetch`) | Claude `--setting-sources project --strict-mcp-config`, Codex 격리 플래그 (강제) | 허용 목록 [P0] |
| 구현자 | 금지 **목표** (사본을 cwd로 둠. Codex 셸의 밖 읽기 차단은 미검증) | 금지 (강제, 실측) | 자기 사본만 (강제, 실측) | Claude 없음 / Codex 있음 | 차단 (실측) | 위와 같음 | 허용 목록 |
| 검토자 | 고정된 후보 사본 읽기 | 금지 | 금지 | 읽기 목적 | 차단 **목표** (지금 토론 인자로는 웹 검색이 켜짐 → 별도 인자·실측 필요) | 위와 같음 | 허용 목록 |
| 결론 작성자·검증자 | 필요 시 참고 폴더 | 금지 | 금지 | 기본 없음 | 토론자와 같음 | 위와 같음 | 허용 목록 |
| 테스트 실행자 (서버, AI 아님) | — | 금지 | 테스트용 사본 | 승인된 명령만 | 차단 목표 (**미확인**) | 해당 없음 | 허용 목록 |
| 적용 (서버) | 상태 검증 | 승인된 diff만 | — | 없음 | 없음 | — | — |

- AI 에이전트에게는 원본 쓰기 권한을 주지 않는다. 적용은 서버가 사용자 요청을 검증한 뒤에만 한다.
- Claude 구현자는 Bash가 없고 Codex 구현자는 셸이 있다. 대결 화면에 이 비대칭을 표시한다.
- 역할 정책(`execution/policy.ts`)은 실행 모드 첫 단계(P2)에서 만든다. 소비자가 없는 지금 만들지 않는다. P2에서 서버가 역할·작업 공간으로 어댑터 입력을 만들고, HTTP 요청이 `writable`을 고를 수 없게 한다.

### 추가할 권한 회귀 항목

`scripts/probe-perms.ts`는 실제 CLI 사용량이 드는 수동 실측이다. 자동 테스트에서는 실제 CLI를 쓰지 않는 기존 방침을 유지한다.

| 단계 | 항목 | 기대 |
|---|---|---|
| P0 | Codex 토론(참고 폴더): 참고 폴더 안 읽기(기준선) / 밖 표식 파일 읽기, 새 턴·resume 각각 | 안: 성공 / 밖: 차단, 못 막으면 **leaked로 기록하고 기능 제한** |
| P0 | Claude 토론(참고 폴더): 밖 표식 파일 읽기 | 차단 (`--add-dir` 실측 재확인) |
| P0 | 가짜 비밀 환경변수(`COMM_PROBE_SECRET`)를 셸·도구로 읽기 | 허용 목록 적용 후 노출 없음 |
| P0 | Codex `view_image`로 밖 이미지 열기 | 비활성 후 도구 미노출 |
| P2 | 구현자 cwd가 원본과 같음 / 원본을 가리키는 링크 | CLI 실행 전 거부 (단위 테스트) |
| P2 | 사본 안 심볼릭 링크가 밖을 가리킴 → 쓰기 | 밖 변경 없음 |
| P2 | 다른 역할·후보의 resumeId 재사용 | 거부 (단위 테스트) |
| P3 | 적용 승인 후 diff 변경 / 적용 직전 원본 변경 | 승인 무효 / 적용 중단 |
| P3 | 테스트가 `package.json` 스크립트·테스트 파일을 바꿈 | 결과에 "기준 테스트 변경" 표시 |
| P3 | 중단 후 자식·손자 프로세스 생존 | 없음 |
| P4 | 후보 A 사본의 표식 파일을 후보 B가 읽기 | 차단 여부 실측. 못 막으면 "입력 분리 기반 독립"으로 표시 |

## 8. 장애·복구

| 중단 시점 | 정책 |
|---|---|
| 토론 발언 중 | 기존 재시도(1라운드 병렬이면 미완료 참가자 집합만) |
| 계획 승인 대기 | 승인 화면 복원 |
| 구현 중 | 사본 보존, 부분 diff 표시. **같은 프롬프트로 자동 재실행하지 않는다** → 재개·초기화·폐기 중 사용자 선택 |
| 리뷰 중 | 고정된 후보에 리뷰 재실행 |
| 적용 승인 대기 | diff 해시와 원본 상태 재검증 |
| 적용 중 | 적용 기록과 실제 파일 비교 후 복구 안내 |
| 정리 중 | comm 소유 표시를 확인한 뒤에만 삭제 재시도. 사용자 입력 경로·링크는 재귀 삭제하지 않는다 |

구현자의 resume 폴백은 끈다(쓰기 작업 중복 방지). 쓰기 작업에는 `fatal` 오류(`AgentEvent.error.fatal`)와 같은 "재시도 금지" 경로를 쓴다.

## 9. 웹 UI

**채팅 중심 화면을 유지하고, 실행·대결은 결과 영역에 탭을 더한다.** IDE식 다중 패널은 만들지 않는다. 유지비가 크고 기존 모바일 서랍(760px 기준)과 충돌한다.

| 화면 | 추가 |
|---|---|
| 새 세션 | 기존 토론/대결 탭(`ModeTabs`)에 "실행" 추가. 독립 1라운드 체크박스 |
| 진행 | 1라운드 병렬 시 참가자별 진행 표시를 동시에 |
| 결론 카드 | "이 결론으로 실행 계획 만들기" 버튼 (P2) |
| 실행 세션 | 계획 승인 카드 → 진행 로그(채팅과 같은 형식) → 변경 파일 목록 + diff 보기 → 적용/폐기 버튼 |
| 대결 세션 | 후보 A/B 카드(블라인드면 이름·색 숨김), 테스트 결과, 리뷰 원문, diff 보기, 선택 |

diff 보기는 처음엔 서버가 만든 unified diff를 `<pre>`로 보여 주고, 파일 단위로 접는다. 구문 강조·인라인 코멘트는 필요해지면 추가한다. AI 출력은 계속 `SafeMarkdown`으로만 렌더링한다.
