# Codex MCP 격리 설계 (2026-12-21, codex-cli 0.169.0)

## 의도

`codex exec`가 사용자 `~/.codex/config.toml`의 MCP 서버·플러그인과 ChatGPT 앱 커넥터를 그대로 불러온다. MCP 서버는 샌드박스 밖 별도 프로세스라 차단을 보장할 수 없다(스펙 §12.1 미해결 항목). 토론 모드와 실행 모드(구현자) 모두에서 막는다.

## 실측 (스크래치 측정, 후보당 1턴)

판정: 세션 기록 `rollout-*.jsonl`의 `additional_tools`·`world_state.tools`에 노출된 `mcp__*` 도구, 그리고 프로젝트 `.codex/config.toml`에 넣은 가짜 MCP 서버가 마커 파일을 만드는지.

| 후보 | 사용자 MCP(node_repl/cua_repl) | 앱 커넥터(codex_apps 10개) | 신뢰 폴더 `.codex/config.toml` MCP |
|---|---|---|---|
| 현재 인자 | 로드 | 로드 | **실행됨**(샌드박스 밖 프로세스) |
| `--ignore-user-config` | 차단 | 로드 | 차단 |
| `--ignore-user-config --disable apps` | 차단 | 차단 | 차단 |
| 별도 CODEX_HOME | 차단 | 로드 | — |

- resume: 예전 인자로 만든 세션을 새 플래그로 resume해도 MCP 도구가 빠진다(world_state 델타로 제거). 기존 세션 호환 유지.
- 신뢰되지 않은 폴더의 프로젝트 설정은 원래 무시된다(경고 출력). 사용자가 신뢰한 폴더를 참고 폴더로 고르면 현재 인자에선 그 폴더 설정의 MCP 명령이 실행된다 → 이 변경으로 같이 닫힌다.
- 남는 것(비목표): `~/.codex/AGENTS.md` 지침, 스킬 목록(텍스트), `collaboration.*` 하위 에이전트 도구(`--disable multi_agent`로 안 꺼짐). 모두 샌드박스 안에서 동작한다.
- 사용자 config에 `model` 설정이 없어 모델은 바뀌지 않는다. 대신 사용자 config의 다른 값(추론 강도 등)도 무시된다.

## 접근법

1. **고정 플래그 (채택)**: 모든 `exec`/`exec resume`에 `--ignore-user-config --disable apps`. 사용자 설정 이름과 무관하고 변경이 작다.
2. 별도 CODEX_HOME: 앱 커넥터를 못 막고, `auth.json` 토큰 갱신 분기 위험, 세션 기록 경로 변경 → 탈락.
3. 사용자 설정에서 서버 이름을 읽어 `-c mcp_servers.<이름>.enabled=false`: 앱·신뢰 폴더 설정·새 항목을 놓친다 → 탈락.

사용자 결정: 1 + 실행 중 감시 + 버전 확인.

## 설계

1. **플래그**: `buildCodexArgs`의 공통 인자(토론·구현자, 새 턴·resume 전부)에 `--ignore-user-config --disable apps`를 상수(`CODEX_ISOLATION_ARGS`)로 넣는다. `scripts/probe-perms.ts`가 Codex를 띄우는 경로도 같은 상수를 쓴다.
2. **실행 중 감시**: `createCodexMapper`가 `item.started`/`item.completed`에서 `item.type === "mcp_tool_call"`을 보면 `error`("MCP 도구 호출 차단: <서버>.<도구>")를 내서 턴을 실패시킨다(runCli가 프로세스 그룹 정리). 기존 `ITEM_LABELS`의 "도구 호출" 상태는 제거.
   - 한계: code mode(`functions.exec` JS)로 호출하면 `exec --json`에 항목이 안 나온다(기존 Gotcha). 감시는 2차 방어이고 1차는 플래그다.
3. **버전 확인**: `checkCodexStatus`가 설치 확인 뒤 `codex exec --help` 출력에 `--ignore-user-config`가 있는지 본다. 없으면 `{ state: "error", hint: "Codex CLI 업데이트 필요 (--ignore-user-config 미지원)" }` → 발언자로 못 고른다. 버전 숫자 대신 도움말의 플래그 존재로 판정한다(기능 기준이라 버전 체계 변화에 강함).
4. **실측 회귀 확인(내 제안)**: `scripts/probe-perms.ts codex`에 "노출된 MCP 도구 0개"(rollout `additional_tools`·`world_state.tools`) 항목을 추가한다. Codex 업그레이드 때 이걸로 플래그가 아직 먹는지 확인한다.

## 테스트

- `buildCodexArgs`: 토론/참고 폴더/구현자 × 새 턴/resume 모두 두 플래그 포함.
- 매퍼: `mcp_tool_call` 항목 → `error`, 그 외 항목 영향 없음.
- `checkCodexStatus`: 도움말에 플래그 없음 → error, 있음 → 로그인 확인으로 진행, 도움말 시간 초과 → 기존 시간 초과 상태.
- 실 CLI: `npx tsx scripts/smoke.ts` + 확장한 probe 1회.

## 문서

스펙 §12.1 "미해결" 항목을 해결로 갱신, CLAUDE.md Gotchas에 플래그·신뢰 폴더 구멍·감시 한계 기록, CHANGELOG.

## builder에게 맡김

에러 문구 세부, 상수 위치, 도움말 확인 결과 캐시 여부.
