# Claude Code CLI ↔ comm 토론 연동 방식 결정

## 배경
- 개발은 Claude Code CLI 세션에서 하고, 설계 쟁점은 comm(AI 회의실)에서 Claude·Codex 토론으로 정한다.
- 지금 CLI → comm은 사용자가 주제를 복붙한다. comm → CLI는 결론 파일(data/sessions/<id>.result.md)을 CLI가 직접 읽는다(세션 id만 알려 주면 됨).
- 관련 코드: server/http.ts, server/orchestrator/prompts.ts, server/orchestrator/runSession.ts, web/components/NewSessionForm.tsx, CLAUDE.md Gotchas

## 제약 (CLAUDE.md 실측·규칙)
- 주제는 Claude --append-system-prompt 인자로 들어가서 4000자 상한이 있다. 가변 길이 입력을 인자로 넘기는 코드를 새로 만들지 않는다(프롬프트는 stdin).
- 서버는 Host·Origin이 로컬인 요청만 받는다. AI 출력은 SafeMarkdown으로만 렌더링한다.
- 참고 폴더: Claude는 --add-dir, Codex는 cwd + 홈 아래 읽기 차단(참고 폴더만 허용). data/는 gitignore 대상이다.
- 근거 링크(server/evidence.ts)는 실경로 고정(referencePin)·O_NOFOLLOW_ANY로 경쟁을 막는다.

## 후보
A. 경로 삽입: 새 세션 폼의 "자료 불러오기"가 정해진 폴더(예: docs/discussions/)의 md 목록을 보여 주고, 고르면 주제에 "이 파일을 반드시 읽어라" 문구와 경로를 넣고 참고 폴더를 지정한다. 모델이 직접 읽는 데 의존한다.
B. 내용 고정: 서버가 고른 md를 읽어 session_start에 스냅샷(brief)으로 저장하고, 모든 참가자 프롬프트(stdin)에 넣는다. 4000자 제한 밖이고, 참가자·재시도가 같은 내용을 본다.
C. API 자동화: CLI가 curl로 POST /api/sessions를 불러 세션 생성까지 한다(서버 실행 필요, 세션마다 구독 사용량 → 사용자 확인).
(조합이나 다른 안도 가능)

## 따져 볼 것
- 각 안이 막는 실패: 모델이 파일을 안 읽음, 토론 중 파일 수정, 참가자별로 다른 내용, 재시도·후속 질문 때 재현성
- B의 보안: 읽을 폴더 범위, 링크·FIFO·크기 상한, evidence.ts 방식을 재사용할지, 비밀값 유출(자료가 모델로 전송됨)
- B의 정합성: restoreHistory·planRetry·독립 1라운드·후속 질문에서 brief를 언제·몇 번 넣는가, 토큰 비용
- 결론 회수: result.md 직접 읽기로 충분한가, 아니면 결론을 자료 폴더에 되쓰는 기능이 필요한가
- 실행 모드(P2) 계획 입력(토론 결론 → 계획)과 겹치거나 재사용할 부분
- 구현 비용 대비 쓸모(사용자 1명, 로컬 전용)

## 결론 형식
- 채택안과 이유
- 최소 구현 범위(파일·함수 단위)와 범위 밖
- 보안·정합성 규칙(테스트로 확인할 항목)
- 미해결 쟁점·사용자 결정 필요 사항
