# 끊긴 발언부터 재시도 — 설계

## 의도

발언 하나가 실패(CLI 연결 끊김·시간 초과·로컬 LLM 서버 꺼짐)하거나 서버가 재시작돼 중단되면, 세션은 그 자리에서 끝나고 후속 질문밖에 할 수 없다. 끊긴 발언부터 그대로 이어가거나, 거기까지의 토론으로 결론만 내도록 한다. 연결 확인은 프롬프트(회의 시작·후속 질문·재시도)를 보낼 때만 한다.

## 결정 (대화에서 확정)

- 끊김 처리: 세션은 지금처럼 `failed`/`interrupted`로 끝내고, 화면에서 재시도 여부를 묻는다(일시정지 방식 아님 — 실행 자리를 붙잡지 않고 서버 재시작에도 기록만으로 이어감).
- 연결 확인 시점: 창 포커스 자동 확인 제거. 서버 시작 1회, ↻ 수동, 프롬프트 전송 직전(시작·후속·재시도)만.

## 목표 / 비목표

- 목표: `failed`·`interrupted` 세션에 [끊긴 발언부터 재시도] [여기까지로 결론] 버튼. 재시도는 실패한 구간(첫 토론 또는 마지막 후속 질문)의 끊긴 라운드·참가자부터 남은 라운드와 결론까지 진행.
- 비목표: `stopped`(사용자가 직접 중지) 재시도 — 기존 후속 질문으로 충분. 자동 재시도.
- 안티골: 이미 끝난 발언을 다시 시키는 것 / 재시도 후 기록 복원(`restoreHistory`)이 틀어지는 것.

## 설계

### 재개 위치 계산 (`server/orchestrator/retry.ts`, 순수 함수)

`planRetry(events, participants) → RetryPlan | string(불가 사유)`
- 마지막 `session_start`/`followup_start`가 구간 시작: `startRound`, `rounds`(합의 모드면 상한), `untilConsensus`, 질문(후속이면).
- 구간 안에 `summary_start` 또는 `rounds_end`가 있으면 → `{ from: "summary" }`.
- 아니면 구간 안 `turn_end`를 라운드별로 세어, 참가자 전원이 끝내지 않은 첫 라운드 R과 그 라운드에서 아직 말하지 않은 첫 참가자 순번 i → `{ from: { round: R, index: i }, agreed: R 라운드에서 이미 [합의: 예]인 수 }`. 모든 라운드가 끝났으면 `summary`.
- 이전 재시도(`retry_start`)가 있어도 같은 규칙(turn_end 기준)으로 계산된다.

### 실행 (`runSession`)

- 새 옵션 `retry: { history, resumeIds, plan, mode: "resume" | "conclude" }`. `session_start`/`followup_start` 대신 새 이벤트 `retry_start { round, mode }`를 낸다.
- `resume` 모드: 계획한 라운드·순번부터 기존 루프를 돈다(그 라운드의 이미 끝난 합의 수 반영). `conclude` 모드 또는 `from: "summary"`: 바로 결론.
- 프롬프트: 재시도 턴에 이어갈 CLI 세션이 없으면 후속 질문과 같은 폴백(전체 기록 프롬프트). 있으면 그 세션에 새 발언만 준다(기존 규칙). 후속 구간에서 질문을 아직 못 받은 참가자는 질문을 함께 받는다.
- `restoreHistory`는 `retry_start`를 무시한다(완료된 `turn_end`만 기록) → 이후 후속 질문도 정상 복원.

### 서버

- `SessionManager.retry(id, mode)`: `continue`와 같은 준비(점유·reopen·실패 시 release). 상태가 `failed`/`interrupted`가 아니면 거부.
- `POST /api/sessions/:id/retry` `{ mode }` → 참가 에이전트 재확인 후 시작. 오류 코드는 후속 질문과 같음(404·409·503·400).

### 화면

- `ResultCard` 실패/중단 배너에 마지막 오류 문구와 버튼 2개: [끊긴 발언부터 재시도] [여기까지로 결론] (`stopped`엔 없음). 다른 세션 진행 중이면 비활성.
- `sessionView`: `retry_start` → `status: running`, 오류 표시 해제, 채팅에 "↻ 재시도 (N라운드부터)" / "↻ 여기까지로 결론" 구분선.
- `App`: 포커스 자동 확인 제거(`FOCUS_REFRESH_MIN_MS` 삭제).

## 빌더에게 맡김

- 테스트: `planRetry`(첫 토론 중간·후속 구간·결론 중 실패·합의 수·라운드 완료), runSession 재시도(이미 끝난 발언 재실행 안 함, 결론까지), API 상태 검증, sessionView 구분선. 실제 CLI 호출 없음.
