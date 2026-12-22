# 라운드마다 확인 — 설계 (짧은 설계)

## 의도

자동 진행(주제 던지고 결론만 보기)은 유지하면서, 원할 때는 라운드마다 멈춰 방향을 잡게 한다.
2026-12-21 절충안의 ②. ①진행 중 지시(PR #8)의 지시 대기열을 "지시 추가 후 계속"에 재사용한다.

## 목표 / 비목표

- 목표: 라운드 옵션 "라운드마다 확인". 라운드가 끝날 때마다 멈추고 **계속 / 결론 / 지시 추가 후 계속** 중 고른다. 새 세션·후속 질문 둘 다.
- 목표: 멈춤 중 서버 재시작 → 기존처럼 중단됨, 재시도하면 다음 라운드부터(다시 라운드마다 확인으로).
- 비목표: 멈춘 채 실행 자리 비우기(사용자 결정: 실행을 살려 둔 채 기다림 → 멈춘 동안 다른 세션 시작 불가), 합의 표시와 결합, 멈춤 자동 해제(시간 제한).
- 안티골: 멈춤이 `session_end`처럼 보여 화면이 끝난 세션으로 바뀌거나 재접속을 멈추는 것.

## 접근 (사용자 선택: A)

- **A. 실행을 살려 둔 채 기다림 (선택)**: `runSession`이 라운드 끝에서 사용자 선택을 await. 지시 대기열·결론 요청·중지를 그대로 쓴다.
- B. 실행을 끝내고 "멈춤" 상태로 저장, 계속 = 재시도식 재실행: 자리를 비우지만 상태·배지·재접속·재개 경로까지 바뀌어 범위 2~3배.

## 동작

- **저장 형식**: 새 플래그 `confirmEachRound: true` (`session_start`·`followup_start` 이벤트, `SessionMeta`, `CreateSessionInput`·`FollowupInput`). rounds는 숨은 상한 `UNLIMITED_ROUNDS`(50)로 저장한다. 합의 모드와 함께 쓰지 않는다(`untilConsensus`와 동시 지정은 400). 무제한 판정(`isUnlimited`)과 겹치지 않음: 그건 `untilConsensus` 전제.
- **프롬프트**: 라운드 머리 `[라운드 N · 라운드마다 확인]`(상한 숨김). 마지막 라운드 수렴 지시는 넣지 않는다(언제 끝날지 사용자가 정함). 합의 표시 지시 없음.
- **멈춤**: 라운드의 마지막 발언이 끝나면(독립 1라운드 포함) `round_pause { round }` 이벤트를 내고 선택을 기다린다. 상한(50) 라운드 뒤엔 멈추지 않고 결론으로(`rounds_end` reason `max`).
- **선택**
  - 계속: `round_resume { round }` 후 다음 라운드. 그사이 보낸 지시는 다음 턴 직전 flush로 들어간다(①과 같은 경로).
  - 결론: 기존 `rounds_end { reason: "user" }` → 결론. "지금 결론 내기" 버튼·API도 멈춤 중이면 같은 효과.
  - 중지: 기존 중지(abort가 기다림을 풀고 stopped).
- **지시**: 멈춤 중에도 접수(결론 정리 전이므로). 계속하면 다음 첫 턴 직전에 저장된다.
- **재시도**: `planRetry`는 `turn_end`만 보므로 라운드 경계에서 끊긴 세션은 다음 라운드 첫 참가자부터. `RetryPlan`에 `confirmEachRound`를 실어 재시도 실행도 라운드마다 멈춘다.
- **복원**: `restoreHistory`는 새 이벤트를 무시해도 된다(발언·지시 위치 영향 없음).

## 서버·API

- `POST /api/sessions/:id/next-round` → 200 `{ ok: true }` / 409(진행 중이 아니거나 멈춤 상태가 아님). (`SessionManager.continue`는 이미 후속 질문 이름이라 `nextRound`로 구분)
- `POST /api/sessions/:id/conclude`: 멈춤 중이면 기다림을 풀고 결론(지금처럼 플래그도 세움).
- `SessionManager`: `Running.paused: ((action) => void) | null`, `nextRound(id): boolean`, `conclude(id)` 확장. `RunSessionOptions.waitAtRoundEnd?: (round) => Promise<"continue" | "conclude">` (abort 시 해제는 runSession이 signal로 처리).

## 화면

- 라운드 선택에 "라운드마다 확인" 추가(새 세션·후속 질문). 안내 한 줄: "라운드가 끝날 때마다 멈추고, 멈춘 동안 다른 세션은 시작할 수 없습니다".
- 멈춤 = 마지막 `round_pause` 뒤에 `round_resume`·`rounds_end`·`turn_start`가 없음 → `SessionView.paused = { round }`. 세션 상태는 running 그대로.
- 멈춤 중: 상태 줄 라운드 표시 "R3 · 확인 대기", 지시 입력칸 아래 버튼 **계속**(입력칸에 글이 있으면 지시를 먼저 보내고 계속 = "지시 추가 후 계속") / **결론 내기**. 채팅에 "⏸ R3 끝 · 확인 대기" 구분선(계속하면 "▶ 계속"으로 남김).
- 상태 줄 진행 막대: 상한을 보여주지 않음(무제한과 같은 방식).

## 빌더 재량

문구 세부, 버튼 배치, 테스트 구성. 회귀 테스트 최소: 라운드마다 멈춤·계속·결론·중지, 독립 1라운드 뒤 멈춤, 멈춤 중 지시가 다음 턴에, 상한 뒤 멈추지 않음, 재시도가 다음 라운드부터 다시 멈춤, next-round API 409, 화면 paused 판정.
