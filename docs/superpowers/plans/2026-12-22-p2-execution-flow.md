# P2 PR2: 실행 흐름·API·화면 구현 계획 (승인됨, 구현 전)

- 작성: 2026-12-22. 브랜치 `feat/p2-execution-flow`(main `d4eee63` 기준). 이 문서가 구현 계획의 원본이다.
- 시작 프롬프트 원문: [discussions/2026-12-22-p2-scope.md](../../discussions/2026-12-22-p2-scope.md) "PR2 시작 프롬프트". 이 문서가 그 프롬프트의 "먼저 보여줄 계획"이고, 사용자 승인을 받았다(2026-12-22).
- 상위 설계: [implementation-mode.md](../../implementation-mode.md), [architecture-plan.md](../../architecture-plan.md) §4·§7·§8.

## 0. 선행 조건 확인 결과 (2026-12-22)

- PR1(`server/execution/`)은 main에 있다(PR #9). 기준선: `npm run typecheck` 통과, 테스트 788개 통과.
- 실측 결과: `~/Library/Application Support/comm/execution/probe/p2-20261222-080432`(Claude), `p2-20261222-075814`(Codex). 검토자의 쓰기·curl·웹·지침·노출 도구는 모두 blocked다. leaked는 Codex 전역 `AGENTS.md` 하나이고, 이미 수용하기로 한 항목이다. 이 실측 파일은 git에 없다. 다른 컴퓨터에서는 `npx tsx scripts/probe-perms.ts --suite p2`로 다시 확인할 수 있다(사용량이 든다).

## 1. 사용자 결정

| 쟁점 | 결정 |
|---|---|
| comm 자신을 원본으로 쓰기 | **시작할 때 400으로 거부한다.** 조건은 세션 기록 폴더(`data/sessions`)가 원본 안에 있는 경우다. 기록 저장이 `baselineHash`를 바꿔 승인이 항상 무효가 되기 때문이다. 실행 기록을 외부 루트에 따로 저장하는 안은 버렸다. 저장소가 둘이 되고, `agents.json`·대화 기록 같은 다른 `data/` 쓰기는 여전히 승인을 무효로 만든다. 화면에도 안내한다 |
| 서버 재시작 뒤 부분 diff | 만들지 않는다(WeakSet 진위 검사). 고정 전에 끊겼으면 "diff 없음"으로 표시하고 폐기만 허용한다 |
| 타임아웃 | 구현자 30분. 계획·검토는 기존 턴과 같다(5분, `deps.turnTimeoutMs`가 있으면 그 값) |

## 2. 상태 전이

세션 `status`에 `awaiting_approval`을 추가한다. 세부 단계는 `phase` 이벤트로 남기고, 전이 판정은 PR1 `transition()`(`server/execution/approval.ts`)을 쓴다.

```
POST /sessions(mode=execute)
 └ [running] planning ── 계획 실패·계획 중 원본 변경 → failed
     └ plan_ready → session_end(awaiting_approval)   ← 실행 자리를 놓음, markInterrupted 대상 아님
         ├ approve(해시 일치) → [running] preparing → implementing → reviewing → apply_approval → session_end(done)
         │    ├ 사본 검증 중 원본 변경(prepareWorkspace)·정책 거부(buildRoleInput) → failed, 구현자 CLI 0회
         │    ├ 구현 실패·중지 → failed/stopped + 부분 diff(changes_ready partial), 사본 보존
         │    ├ 후보에 링크 생김(CandidateRejectedError) → failed
         │    ├ 검토 실패 → done + review_end(ok:false) = "리뷰 없음"
         │    └ 서버 재시작 → interrupted (기존 markInterrupted)
         ├ approve(해시 불일치) → 409 + 바뀐 경로, awaiting_approval 유지 (화면: "다시 계획" = reject 후 같은 입력으로 새 세션)
         └ reject → phase discarded + session_end(stopped)
 done/failed/stopped/interrupted ── discard → 사본만 삭제(소유 표시 확인), runs/<id>의 plan·patch·review 보존
                                    → phase discarded + session_end(이전 status) (SSE가 마지막 이벤트=session_end로 끝을 안다)
```

- 계획 단계는 **원본을 앞뒤로 두 번 스캔한다**. 계획을 쓰는 동안 원본이 바뀌면 그 계획은 실패다.
- **동시성**: approve·reject·discard는 모두 `occupy()`로 자리를 **await 전에 동기적으로** 잡는다. 그래서 최초 요청 하나만 통과하고 나머지는 Busy(409)다. 다른 세션이 실행 중이어도 409이고, 승인 대기 상태는 그대로 남는다. `deleting`과 `deletePending`도 확인한다.
- **승인 순서**: `approvePlan` 재계산 → `store.reopen`(running) → `approved` 이벤트 append.
  - `reopen`이 실패하면 아무것도 바뀌지 않는다.
  - `append`가 실패하면 `finish(awaiting_approval)`로 되돌린다. 이것도 실패하면 재시작 때 interrupted가 된다. 어느 경우든 구현자는 띄우지 않는다.
  - 마지막 `plan_ready` 뒤에 `approved`가 이미 있으면 다시 승인할 수 없다(409).
- 실행 세션(`meta.mode === "execute"`)에는 continue·retry를 거부하고(409), conclude·directive·next-round는 false/409를 돌려준다. `Running`에 실행 세션인지 표시를 둔다.
- 종료는 모두 `store.finish`를 거친다(기존 `end()` 경로).

## 3. 이벤트 (`server/types.ts` `SessionEvent`에 추가)

| 이벤트 | 내용 |
|---|---|
| `session_start` | 기존 필드에 `mode?: "execute"`를 더한다. topic = 요구사항, referenceDir = 원본, participants = [구현자 슬롯(proposer), 검토자 슬롯(critic)], rounds 1 |
| `phase` | `{ phase: ExecState }` |
| `plan_ready` | `{ planHash, baselineHash, fileCount, byteCount, excluded: Excluded[], missingSections: string[], expectedFiles: string[] }` |
| `approved` | `{ planHash, baselineHash }` |
| `workspace_ready` | `{ candidate, fileCount }` |
| `changes_ready` | `{ candidate, changesHash, added, modified, deleted, outOfPlan: string[], partial?: true, sourceWarning?: string }` |
| `review_end` | `{ candidate, changesHash, ok: boolean, text? }` (ok:false = 검토 실패) |

- 발언은 기존 `turn_start`·`turn_end`를 재사용하므로 델타·도구 목록·재접속 복원이 그대로 동작한다. 라운드 번호는 계획 1, 구현 2, 검토 3이고, 화면은 이를 단계 이름으로 바꿔 표시한다.
- 계획 원문은 계획 작성자의 `turn_end.text`다. 승인할 때 이 원문으로 planHash를 다시 계산한다.
- `restoreHistory`·`planRetry`는 실행 세션에서 쓰이지 않는다(continue·retry 거부). 모르는 이벤트는 무시한다.

`SessionMeta`에 `mode?: Mode`와 `execution?: { projectDir(실경로), root(외부 저장 루트), fromSessionId? }`를 추가한다. mode가 없으면 discuss다.

## 4. API (`server/http.ts`)

| 경로 | 동작·오류 |
|---|---|
| `POST /api/sessions` `{ mode:"execute", requirement, projectDir, implementer, reviewer, fromSessionId? }` | 400: 요구사항 없음 또는 4000자 초과, 절대경로가 아니거나 폴더가 아님, `resolveStorageRoot` 겹침(StorageRootError), 세션 기록 폴더가 원본 안에 있음, 구현자가 `claude-cli`가 아님, 검토자가 CLI가 아님, fromSessionId에 결론이 없음. 에이전트 상태를 다시 확인한다(recheck). body에 `writable`은 받지 않는다 |
| `POST /api/sessions/:id/plan/approve` `{ planHash, baselineHash }` | 400: 해시가 문자열이 아님. 404: 없음. 409: 해시 불일치(`{ error, paths }`), 상태 아님, 이미 승인됨, 실행 중, 삭제 중. 500: 승인 저장 실패 |
| `POST /api/sessions/:id/plan/reject` | 409: 상태가 awaiting_approval가 아님 |
| `GET /api/sessions/:id/changes` | `{ changesHash, currentHash?, tampered, files: [{ path, type, diff, outOfPlan }], review: { status: "ok"\|"none"\|"invalid"\|"unstructured", text?, findings, unparsed }, sourceWarning?, discarded }` |
| `POST /api/sessions/:id/discard` | 409: 실행 중이거나 이미 폐기됨. 500: 소유 표시 불일치(경로·이유 표시, 자동 반복 삭제 없음) |

- `StaleApprovalError`·`PolicyError`·`CandidateRejectedError`·`InvalidTransitionError`는 409로 바꾼다. 2차 결론의 "정책 예외 → 409"가 이것이다.
- **리뷰 상태**:
  - 검토 실패이거나 `review_end`가 없으면 `none`(리뷰 없음).
  - 리뷰한 changesHash가 지금 사본의 재스캔 해시와 다르면 `invalid`(리뷰 무효).
  - `parseReview`의 `formatOk`가 false면 `unstructured`(원문 + "구조화 실패").
  - "지적 없음"은 `ok`이면서 findings가 0개이고 "없음" 줄이 있을 때만 표시한다.
- **변조 판정**: `currentHash` = 기준 스냅샷(`runs/<id>/baseline`)과 사본을 다시 스캔해 freezeCandidate와 같은 방식으로 계산한 해시다. 표시용이라 서버가 재시작한 뒤에도 동작한다. 정책 관문(WeakSet)과는 별개다.

## 5. 외부 저장소 (실행 id = 세션 id)

```
<root>/runs/<세션id>/plan.md, integrity.json(계획 때 스캔), baseline/
<root>/runs/<세션id>/candidates/a/changes.json(changesHash·changes·파일별 diff·outOfPlan), changes.patch, review.md
<root>/workspaces/<세션id>/a/   (.comm-workspace 소유 표시)
```

- `meta.execution.root`로 세션과 외부 기록을 연결한다. 2차 결론의 "외부 실행 기록 연결"이 이것이다.
- 데모(`COMM_FAKE=1`)는 `<DEFAULT_EXEC_ROOT>/demo`를 쓴다.
- 세션을 삭제하면 사본(소유 표시를 확인한 뒤에만)과 `runs/<id>`를 지운다. 소유 표시가 맞지 않는 사본은 남기고 경고만 한다(세션 삭제는 막지 않음). → **구현 후 변경(2026-12-23, Codex 적대적 리뷰)**: 사본을 못 지우면 세션 삭제도 실패시키고 기록·`deletePending`을 남긴다(경고만 하면 사본이 고아로 남고 경로 확인 수단이 사라짐).

## 6. 파일별 변경

| 파일 | 변경 |
|---|---|
| `server/types.ts` | `awaiting_approval`, 새 이벤트, `SessionMeta.mode·execution`, `CreateExecutionInput` |
| `server/orchestrator/turn.ts` (신규) | `runSession`의 `runOnce`(타임아웃·abort·델타·도구 이벤트 전달)를 `runTurn`으로 꺼낸다 |
| `server/orchestrator/runSession.ts` | `runTurn`을 쓴다(동작은 같음, 기존 테스트로 회귀 확인) |
| `server/execution/flow.ts` (신규) | `runPlanning`, `runImplementation`. PR1 함수(`scanSource`·`approvePlan`·`prepareWorkspace`·`buildRoleInput`·`freezeCandidate`·`sourceWarning`·`parseReview`)는 호출만 한다. 정책·해시는 다시 구현하지 않는다. 구현자는 resume 폴백도 재실행도 하지 않는다 |
| `server/execution/prompts.ts` (신규) | 계획 작성자·구현자·검토자 프롬프트, `PLAN_SECTIONS`, `missingSections`, `expectedFiles` 파싱. 요구사항·결론·계획·diff처럼 길이가 정해지지 않은 입력은 stdin 프롬프트로만 넘긴다(시스템 프롬프트 인자 금지, Gotcha). 검토 프롬프트의 diff는 상한을 둔다. 검토자는 파일을 직접 읽을 수 있다 |
| `server/execution/approval.ts` | `approvePlan`에 `id?`를 추가한다(기존 테스트 호환) |
| `server/execution/changes.ts` | 파일별 diff 배열을 고정 결과에 넣고, 스냅샷과 사본을 다시 스캔해 해시를 내는 함수를 추가한다(freezeCandidate와 공통 계산) |
| `server/execution/workspace.ts` | `removeWorkspace(root, id, candidate)`: 링크가 아니고 소유 표시 id·candidate가 일치할 때만 rm |
| `server/sessionManager.ts` | `launch(run, runner)`로 일반화한다(토론 호출부 3곳은 runSession으로 감싼다). `startExecution`·`approve`·`reject`·`discard`를 추가하고, delete에서 사본·runs를 정리하며, continue·retry는 거부한다. 타임아웃 설정을 추가한다 |
| `server/http.ts` | 위 경로, 실행 입력 검증, 409 변환, 기록 폴더가 원본 안에 있으면 거부(`within`) |
| `server/main.ts`, `server/paths.ts` | 매니저에 sessionsDir·execRoot를 넘기고, 데모 저장 루트를 분리한다 |
| `server/agents/demo.ts` | 계획 프롬프트면 섹션을 갖춘 계획을 쓰고, 구현자면 cwd에 파일을 쓰고, 검토자면 `REVIEW_FORMAT` 한 줄을 낸다 |
| `web/components/ModeTabs.tsx` | "실행" 탭 |
| `web/components/ExecuteForm.tsx` (신규) | 요구사항 또는 토론 결론 선택, 프로젝트 폴더, 구현자(Claude만)·검토자 선택, 코드 전송 안내("소스코드가 각 CLI를 통해 Anthropic·OpenAI로 전송", "Claude 구현자는 Bash 없음"), comm 원본 불가 안내 |
| `web/components/PlanCard.tsx` (신규) | 계획(SafeMarkdown), 누락 섹션, 제외 파일(접기), 파일 수, 승인·거부. 409면 바뀐 경로와 "다시 계획" |
| `web/components/ExecPhases.tsx` (신규) | 계획 → 승인 → 사본 → 구현 → 검토 → diff 단계 표시 |
| `web/components/ChangesPanel.tsx` (신규) | 파일별 diff(A/M/D, 계획 밖 표시), 리뷰 상태·지적·원문, 원본 변경 경고, 변조 경고, 폐기 버튼 |
| `web/sessionView.ts` | 새 이벤트 리듀서(mode·phase·plan·approved·changes·review) |
| `web/App.tsx`, `web/api.ts`, `web/labels.ts`, `web/styles.css` | 실행 세션 화면 분기, 후속 질문·지시·재시도·결론 버튼 숨김, `awaiting_approval` 배지 |
| 테스트 | `test/execution/flow.test.ts`(매니저 + FakeAgent), `test/server/http.test.ts`, `test/web/sessionView.test.ts`에 추가 |
| 문서 | `implementation-mode.md` §8(확정 API), `CLAUDE.md` Gotchas(comm 원본 거부, awaiting_approval, launch runner), CHANGELOG, handoff |

## 7. 완료 기준 → 테스트 (FakeAgent, 실제 CLI 없음)

1. **정상 흐름**: awaiting_approval → approve → done. `changes_ready`(추가·변경)와 `review_end` ok가 남는다. 원본 `baselineHash`가 전후로 같다(제외 파일 포함, 추가·삭제·변경 0건).
2. **거부**: stopped + discarded. 구현자 호출 0회.
3. **낡은 승인 409**: planHash가 틀렸을 때, 계획 뒤 원본(제외 파일 포함)이 바뀌었을 때(paths 포함). 상태는 유지된다.
4. **승인과 사본 생성 사이의 원본 변경**: `vi.mock`으로 `prepareWorkspace` 직전에 원본을 바꾼다 → failed, 구현자 0회.
5. **동시 승인 두 건**: 하나는 200, 하나는 409. 구현자는 1회만 돈다.
6. **승인과 거부·삭제가 경쟁**: 정확히 하나만 성공한다.
7. **승인 저장 실패**: `store.append` 실패를 주입한다 → 구현자 0회, awaiting_approval 복원.
8. **재시작**: 승인 대기 중이면 상태가 유지되고 새 매니저로 승인할 수 있다. 구현 중이면 interrupted가 된다.
9. **실패**: 구현 실패 → failed + partial diff + 사본 보존. 검토 실패 → done + 리뷰 없음.
10. **중지**: 구현 중 중지 → stopped + partial diff.
11. **리뷰 후 사본 변조**: GET /changes가 tampered와 review `invalid`를 낸다.
12. **토론용 경로 거부**: 실행 세션에 continue·retry를 보내면 409.
13. **폐기·삭제**: 폐기는 사본만 지우고 plan·patch는 남긴다. 삭제는 사본과 runs를 지운다. 소유 표시가 다르면 지우지 않는다.
14. **정책 거부 → CLI 0회**: 구현자로 codex 어댑터를 쓰면 failed이고 codex 호출 0회.
15. **HTTP 검증**: 기록 폴더가 원본 안에 있으면 400, 저장 루트가 겹치면 400, body의 writable은 무시한다.
16. **기존 토론 회귀**: 기존 테스트 전체가 통과한다.

그 다음 확인할 것:
- `npm run typecheck && npm test`
- 데모 모드(`COMM_FAKE=1 PORT=<다른 포트>`) 화면을 헤드리스 Edge로 확인(CLAUDE.md Gotcha: 모바일은 500px)
- 실제 CLI로 작은 임시 프로젝트 1회(사용량이 드니 **실행 전에 사용자에게 묻는다**)

## 8. 제외 (이번 PR 범위 밖)

원본 적용, 테스트 실행, 자동 수정, 구현 재개, Codex 구현자, 링크 지원, 제외 목록·계획 편집, 재시작 뒤 부분 diff 재생성.

## 9. 새 세션 시작 방법

```bash
git clone <repo> && cd comm && npm install   # 이미 있으면 git fetch
git checkout feat/p2-execution-flow
npm run typecheck && npm test
```

새 Claude Code 세션에 다음을 넣는다.

> docs/superpowers/plans/2026-12-22-p2-execution-flow.md 계획대로 P2 PR2를 구현해줘. 계획은 승인됐어. 원래 요구사항은 docs/discussions/2026-12-22-p2-scope.md의 "PR2 시작 프롬프트"야. 실제 CLI 확인 전, push 전에는 물어봐.
