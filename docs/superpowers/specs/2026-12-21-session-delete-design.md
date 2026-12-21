# 세션 삭제·보관 설계 (2026-12-21)

## 의도

테스트로 돌린 토론처럼 필요 없는 세션을 목록에서 치운다. 주 기능은 **완전 삭제**, 보조로 **보관**(지우긴 아까운 것을 숨김).

- 목표: 사이드바에서 한 개씩 보관·꺼내기·삭제. 삭제는 세션이 남긴 파일을 한 번에 지운다.
- 비목표: 여러 개 선택 일괄 삭제(필요하면 다음에), 휴지통·복구, `~/.claude`·`~/.codex` CLI 기록 삭제.
- 안티목표: 진행 중 세션을 지워 실행·SSE가 깨지는 것, 다른 세션·실제 저장소(데모 모드에서) 파일을 지우는 것, 디스크는 실패했는데 화면에선 사라지는 것.

## 접근 (선택: A)

- **A. 메타 `archived` 표시 + 서버 일괄 삭제** ← 선택. 기존 `updateMeta`(디스크 성공 후 캐시)·`storagePaths` 데모 분리를 그대로 탄다.
- B. 보관 목록 별도 파일: 상태 출처가 둘, 삭제 시 동기화·데모 경로 추가 필요. 이득 없음.
- C. 휴지통 폴더 후 비우기: 되살리기는 보관이 이미 맡음. 목적 대비 과함.

## 설계

### 데이터
- `SessionMeta.archived?: true` (해제 시 키 제거).

### SessionStore
- `setArchived(id, archived)`: `updateMeta`로 저장 → 성공 후 캐시 반영.
- `remove(id)`: `SAFE_ID` 검사, `load`로 존재·`meta.id === id` 확인(없으면 false). 세션 큐 안에서 `<id>.result.md` → `<id>.json` 순으로 지운다(json이 마지막: 중간 실패 시 세션이 목록에 남아 다시 지울 수 있음). 모두 성공한 뒤에만 `cache`·`seqs`·`queues`에서 제거.

### SessionManager
- deps에 `threadsDir?` 추가(`main.ts`가 `storagePaths`의 값을 넘김 → 데모는 `demo-llm-threads`).
- `deleting: Set<string>`. 동기 구간에서 검사·등록해 경쟁을 막는다.
- `archive(id, archived)`, `delete(id)`: `running?.id === id`(준비 중 포함), `deleting.has(id)`, 디스크 `status === "running"` → `BusyError`(409). 없음 → `NotFoundError`(404).
- `delete` 순서: 작업 폴더 `workspaceRoot/<id>` → 로컬 LLM 대화 기록 → `store.remove`. 대화 기록은 `meta.resumeIds` 중 슬롯 에이전트가 `openai-compat`인 값만, `THREAD_ID` 형식 검사 후 `threadsDir/<resumeId>.json`을 지운다(파일명은 세션 id가 아니라 nanoid resumeId). 없으면 무시.
- `continue`·`retry`·`subscribe`는 `deleting.has(id)`면 거부(Busy / null→404). 진행 중 세션은 지울 수 없으므로 살아 있는 리스너는 없다. 삭제 중에 들어온 구독만 막으면 된다.

### HTTP
- `PATCH /api/sessions/:id` `{ archived: boolean }` → 갱신된 meta. 다른 필드·타입 오류는 400.
- `DELETE /api/sessions/:id` → `{ ok: true }`.
- 409 진행 중·삭제 중, 404 없음. Host·Origin 로컬 검사(`onRequest`)는 그대로. 메서드 추가로 CORS는 생기지 않음(설정 없음).

### 화면
- `SessionList`: 항목에 hover·focus 시 `보관`/`삭제` 버튼(모바일은 항상 표시). 진행 중이면 비활성.
- 목록 아래 "보관함 보기 (N)" 토글: 켜면 보관 세션만, 버튼은 `꺼내기`/`삭제`.
- 삭제 확인: 작은 modal dialog(주제 + "되돌릴 수 없음"). 전역 dialog CSS는 클래스로 덮고 `height: fit-content`.
- 지금 보고 있는 세션을 지우면 `selected=null`, `?s=` 제거 → 앱의 빈 상태(새 세션 폼). 보관은 보던 화면 유지(목록에서만 숨김).
- 보관된 세션에도 후속 질문 가능(보관 유지). 진행 중 감지(`running`)는 보관 포함 전체 목록 기준.

## 빌더 재량
- 버튼 문구·아이콘, 확인 창 세부 스타일.
- 오류 표시 방식(기존 배너·alert 중 맞는 것).
