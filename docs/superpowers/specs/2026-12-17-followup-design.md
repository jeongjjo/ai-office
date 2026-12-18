# 후속 질문 (Follow-up) — 설계 문서

- 작성일: 2026-12-17
- 상태: 초안 (사용자 승인 대기)
- 상위 스펙: `2026-12-17-ai-roundtable-design.md`

## 1. 의도와 이유

지금은 세션이 끝나면 결론만 나오고 끝이라 추가 지시를 할 수 없다.
끝난 세션 아래 입력창에 **추가 질문 + 라운드 수**를 넣으면, 같은 세션에서 같은 참가자들이
각자의 CLI 세션(resume)을 이어 쓰며 토론을 계속하고, 마지막에 결론을 다시 정리한다.

목적: 회의실 결론을 보고 "이 부분 더 파봐"를 반복해 다음 단계(실행 모드, 상위 스펙 §12)의
설계를 회의실 안에서 다듬는 것. → 결론은 **하나의 문서가 계속 갱신되는 형태(누적 결론)**여야 한다.

## 2. 목표 / 비목표 / 안티목표

**목표**
- 끝난 세션(running이 아닌 모든 상태)에 후속 질문 + 라운드 수(1~5)를 보내 같은 세션에서 토론 재개
- 같은 참가자·역할·참고 폴더, 슬롯별 CLI 세션 resume으로 맥락 유지
- 후속 토론 후 결론 작성자가 **원 주제 + 지금까지의 모든 토론·이전 결론을 반영한 최신 결론 전체**를 다시 작성 (사용자 결정: A안 누적 결론)
- 여러 번 반복 가능. 서버 재시작 후에도 이어갈 수 있음

**비목표**
- 사회자 개입(진행 중 끼어들기)
- 후속 질문 시 참가자·역할 변경
- 결론 버전 비교(diff) UI

**안티목표**
- 후속 결론이 후속 질문에 대한 답만 담아 원래 결론 내용이 사라지는 것
- 후속 토론 중 재접속/새로고침 시 이전 구간 결론이나 텍스트가 중복·유실되는 것
- resume이 안 되어 매 후속마다 맥락 없이 처음부터 토론하는 것 (폴백은 허용하되 전체 기록 전달)

## 3. 제약

- 동시 실행 세션 1개 제한 유지. 다른 세션 실행 중이면 후속 질문도 409.
- 실제 CLI 호출 없는 자동 테스트(FakeAgent)로 검증. 실 CLI는 `scripts/smoke.ts`로 수동.
- Codex resume은 같은 cwd 필요 → 저장된 `meta.referenceDir`(없으면 workspace)를 그대로 사용.

## 4. 접근 방식 (검토한 안)

| 안 | 내용 | 판단 |
|---|---|---|
| **1. 같은 세션 이어쓰기 (채택)** | `SessionManager.continue()`가 저장된 이벤트에서 기록·resumeId를 복원해 `runSession`을 이전 상태로 재개. 같은 이벤트 로그에 이어 붙임 | 요구("같은 세션에서")에 정확히 맞고 SSE 리플레이·재접속 복원 구조 재사용. 사용자 선택 |
| 2. 자식 세션 | 부모 id·resumeId를 물려받는 새 세션 생성 | 저장소 변경 최소지만 목록이 쪼개지고 흐름이 흩어짐 |
| 3. 구간별 파일 | 한 세션에 구간별 이벤트 파일 | 1안 대비 이점 없이 저장/SSE만 복잡 |

## 5. 설계

### 5.1 데이터

- **새 세션 이벤트** `followup_start { question: string; rounds: number; startRound: number }`
  - `startRound` = 직전까지 진행된 마지막 라운드 + 1. 라운드 번호는 세션 전체에서 이어 붙인다(R4, R5…).
- **resumeId 영속화**: `SessionMeta.resumeIds?: Record<slotId, string>`.
  `runSession`에 `onResume(slotId, resumeId)` 콜백을 추가하고, SessionManager가 store에 반영
  (결론 정리 턴 포함, 성공한 모든 턴마다 갱신. resume 실패로 폴백한 경우 새 id로 교체).
  - 이 기능 이전에 만들어진 세션은 resumeIds가 없음 → 폴백(전체 기록 전달)으로 동작.
- **기록 복원**: 저장된 `turn_end`(slotId, round, text) + 각 `session_end.result`(이전 결론) +
  `followup_start.question`으로 transcript 재구성. 미완료 턴(turn_start만 있고 turn_end 없음)은 버린다.
- `meta.status`: 후속 시작 시 `running`으로 되돌리고 `endedAt` 제거, 종료 시 다시 기록.
- `result.md`: 새 결론이 나오면 덮어쓴다. 이전 결론들은 이벤트 로그의 `session_end.result`에 남는다.
  후속이 실패/중지되면 result.md는 그대로(직전 성공 결론 유지).

### 5.2 서버

- `POST /api/sessions/:id/followups` `{ question, rounds }`
  - 400: 질문 빈 값, rounds가 1~5 정수 아님 / 404: 세션 없음 / 409: 그 세션 또는 다른 세션 실행 중
  - 참가자 에이전트가 현재 사용 불가(CLI 미설치·미로그인)면 400
  - 응답 `{ id }`, 즉시 백그라운드 실행
- `SessionManager.continue(id, { question, rounds })`: 기존 `start()`와 Running 생성·emit·종료 처리를 공유하도록
  공통부를 추출. 저장된 `lastSeq`부터 seq를 이어감(store가 이미 세션별 seq 유지).
- `runSession` 입력 확장 (기존 신규 세션 경로는 그대로):
  ```ts
  resume?: {
    question: string;
    startRound: number;
    transcript: Said[];           // 복원한 이전 발언
    previousResult?: string;      // 직전 성공 결론 (있으면)
    resumeIds: Record<string, string>;
  }
  ```
  - 신규 세션: `session_start` 발행 / 후속: `followup_start` 발행 (session_start 재발행 안 함)
  - 라운드 루프는 `startRound .. startRound + rounds - 1`. 라운드 지시(첫/중간/수렴)는 **후속 구간 기준**으로 판단
    (후속 1라운드=첫 지시, 마지막=수렴).

### 5.3 프롬프트

- **후속 첫 턴 프롬프트**: `[후속 질문 · 라운드 1/N]` + 사용자 후속 질문 + (직전 내 발언 이후 다른 참가자 발언이
  있으면 그것) + 역할별 지시. 각 참가자는 resume으로 자기 이전 맥락을 갖고 있으므로 전체 기록은 넣지 않는다.
  직전 결론은 결론 작성자 외 참가자는 본 적이 없으므로 **후속 첫 턴에 직전 결론을 함께 전달**한다.
- **이후 턴**: 기존 `buildTurnPrompt`와 동일 (라운드 표기만 후속 구간 기준).
- **폴백 프롬프트**: 원 주제 + 전체 토론(이전 구간 포함, 후속 질문은 구간 구분선으로 표시) + 직전 결론 + 지시.
- **결론 프롬프트(누적)**: "원 주제와 모든 후속 질문을 반영해 **최신 결론 전체**를 다시 작성. 이전 결론에서
  유지되는 내용도 빠뜨리지 말고, 후속 토론으로 바뀐 점을 반영" + 원 주제 + 후속 질문 목록 + 직전 결론 +
  전체 토론. 섹션은 기존 4개(결론 요약/근거/남은 이견/다음 액션) 유지.
  - 결론 작성자 = 기존 규칙(첫 제안자, 없으면 첫 슬롯) 그대로.

### 5.4 웹 UI

```
┌ 상태바: Claude ○ 대기   후속 1 · R1/2 ━━○──   Codex ● 작성 중  [중지] ┐
│ 📌 원 주제                                                              │
│ … R1~R3 발언 …                                                          │
│ 📄 결론 정리 (1차)          ← 채팅 로그에 기존처럼 남음                 │
│ ── 💬 후속 질문 1: "실행 모드 권한 부분 더 파봐" (2라운드) ──           │
│ … R4~R5 발언 …                                                          │
│ 📄 결론 정리 (2차)                                                      │
├────────────────────────────────────────────────────────────────────────┤
│ 📄 최종 결론 (최신)  [복사] [.md 다운로드]                               │
├────────────────────────────────────────────────────────────────────────┤
│ 💬 후속 질문 [ 텍스트 입력 ............................ ] 라운드 [2▾] [보내기] │
└────────────────────────────────────────────────────────────────────────┘
```

- `reduceView`
  - `followup_start`: status=running, 채팅 로그에 구분선 메시지 추가, 상태바용 `segment = { index, startRound, rounds }` 갱신.
  - `session_end`: `result`가 있을 때만 `view.result` 갱신 → 후속이 실패/중지돼도 직전 결론 카드 유지.
  - ChatLog의 결론 메시지 라벨에 차수 표시("결론 정리 (2차)").
- **ResultCard**: 실패/중지/중단 배너 + (있으면) 직전 결론 카드를 함께 표시. 실행 중에는 직전 결론 유지 표시.
- **후속 입력창**: 세션이 running이 아니고 다른 세션도 실행 중이 아닐 때 ResultCard 아래 표시.
  여러 줄 입력 + 라운드 선택(1~5, 기본 2) + 보내기. 실패 시 서버 오류 메시지 표시.
- **SSE 재구독**: `useSessionStream(sessionId, generation)` — 후속 POST 성공 후 generation을 올려 재구독.
  `ended` 판정은 "마지막으로 받은 이벤트가 session_end"일 때만 (리플레이 중 이전 session_end 때문에 진행 중
  끊김에서 재접속을 포기하지 않도록 followup_start에서 false로 되돌림).
- 세션 목록은 기존대로 createdAt 정렬, 상태 배지만 갱신.

### 5.5 오류·경계

- 후속 중 중지 → `session_end{stopped}`, meta stopped. 다시 후속 질문 가능.
- 후속 중 서버 종료 → 기존과 동일하게 interrupted. 재시작 후 후속 가능.
- resume 실패 → 기존 폴백(1회) 로직 그대로, 폴백 프롬프트만 5.3 기준.

## 6. 테스트

- `runSession` (FakeAgent): 후속 재개 시 `followup_start` 발행·라운드 번호 이어짐·resumeId 전달·후속 첫 턴에
  질문/직전 결론 포함·누적 결론 프롬프트에 직전 결론과 질문 포함·`onResume` 호출
- 기록 복원 함수: turn_end/session_end/followup_start 섞인 이벤트 → transcript·previousResult·startRound, 미완료 턴 제외
- `SessionManager.continue`: 실행 중 409, 상태 running 복귀, seq 연속, 종료 시 meta 갱신, resumeIds 영속화
- `http`: followups 검증(빈 질문, rounds 범위, 404, 409)
- `reduceView`: followup_start 처리, 실패한 후속에서 직전 result 유지, 리플레이 seq 중복 제거
- 실 CLI 스모크: `scripts/smoke.ts`에 후속 1회(라운드 1) 시나리오 추가 — Claude/Codex resume 동작 실측

## 7. builder에게 맡기는 것 (내가 정한 것 포함)

- 내가 정한 것(사용자 확인 대상): 후속 가능 상태 = running 외 전부 / 라운드 기본값 2 / 라운드 번호 세션 전체 연속 /
  resumeId는 meta에 저장 / 후속 첫 턴에 직전 결론을 모든 참가자에게 전달 / result.md는 최신 결론으로 덮어쓰기
- 프롬프트 문구 세부, 구분선·입력창 스타일, `start()`/`continue()` 공통부 추출 방식
