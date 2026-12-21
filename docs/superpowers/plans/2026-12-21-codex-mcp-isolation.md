# Codex MCP 격리 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Codex가 사용자 MCP 서버·플러그인·앱 커넥터·신뢰 폴더 MCP를 불러오지 못하게 막고, 뚫렸을 때 잡아낸다.

**Architecture:** `buildCodexArgs` 공통 인자에 고정 격리 플래그를 넣는다(1차). 매퍼가 `mcp_tool_call` 항목을 보면 턴을 실패시킨다(2차). 상태 확인이 플래그 지원 여부를 보고 구버전을 막는다. 권한 실측 스크립트가 rollout의 노출 도구로 회귀를 확인한다.

**Tech Stack:** TypeScript, Node, vitest, codex-cli 0.169.0

**Spec:** `docs/superpowers/specs/2026-12-21-codex-mcp-isolation-design.md`

## Global Constraints

- 격리 플래그는 정확히 `--ignore-user-config`, `--disable`, `apps` (세 토큰, 이 순서).
- 토론·참고 폴더·구현자 × 새 턴·`exec resume` 모든 경로에 들어간다. `exec resume`도 두 플래그를 받는다(실측).
- 프롬프트는 계속 마지막 인자 `-`(stdin). 플래그는 `-` 앞, resume이면 `<resumeId>` 앞.
- 검증: `npm run typecheck && npm test`. 실제 CLI는 `npx tsx scripts/smoke.ts`, `npx tsx scripts/probe-perms.ts codex`.
- 커밋 메시지 `[구분] 한국어 요약`, 끝에 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- 예전 인자로 만든 세션을 resume → 새 플래그가 붙고 MCP 도구가 빠진 채 이어져야 한다 (Task 1 resume 테스트 + Task 5 smoke 후속 구간).
- `mcp_tool_call`이 `item.started` 없이 `item.completed`로만 와도 실패해야 한다 (Task 2 테스트).
- `codex exec --help`가 시간 초과·비정상 종료 → "업데이트 필요"로 오판하지 말고 기존 시간 초과/오류 상태 (Task 3 테스트).
- 실측 스크립트에서 resume 턴의 world_state는 델타(`full:false`)다 → 마지막 `tools` 상태 기준으로 노출 도구를 봐야 한다 (Task 4 테스트).
- 사용자 `~/.codex/config.toml`에 `model`을 넣어 둔 사람은 그 기본 모델이 무시된다 → 동작은 의도대로, 문서(CLAUDE.md)에만 기록 (Task 5).

---

### Task 1: 격리 플래그

**Files:**
- Modify: `server/agents/codexCli.ts` (`CODEX_WRITE_CONFIG` 아래 상수 추가, `buildCodexArgs`의 `common`)
- Test: `test/agents/codexCli.test.ts`

**Interfaces:**
- Produces: `export const CODEX_ISOLATION_ARGS: string[] = ["--ignore-user-config", "--disable", "apps"]` (주석: 사용자 config의 MCP·플러그인·신뢰 폴더 프로젝트 설정 차단 + 계정 단위 ChatGPT 앱 커넥터 차단, 실측 근거는 설계서).

- [ ] **Step 1: 실패하는 테스트** — `describe("buildCodexArgs 격리")` 안에 `it("모든 경로에 격리 플래그")`:
  `[base, {...base, resumeId:"tid"}, {...base, referenceDir:"/repo"}, {...base, referenceDir:"/repo", resumeId:"tid"}, {...base, writable:true}, {...base, writable:true, resumeId:"tid"}]` 각각 `buildCodexArgs(x).join(" ")`가 `CODEX_ISOLATION_ARGS.join(" ")`를 포함하고 `args.at(-1) === "-"`. resume이면 `args.slice(-2)`가 `["tid","-"]`.
  기존 테스트 `"참고 폴더가 있으면 셸을 켜 둔다"`의 `expect(args).not.toContain("--disable")`는 이제 깨진다 → `expect(args.join(" ")).not.toContain("--disable shell_tool")`로 바꾼다.
- [ ] **Step 2: 실행해 실패 확인** — `npx vitest run test/agents/codexCli.test.ts` → 격리 테스트 FAIL.
- [ ] **Step 3: 구현** — `common` 두 갈래(writable/읽기) 모두에 `...CODEX_ISOLATION_ARGS` 추가.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, `npm run typecheck` 통과.
- [ ] **Step 5: 커밋** — `[feat] Codex 격리 플래그(--ignore-user-config, --disable apps)`

### Task 2: MCP 호출 감시

**Files:**
- Modify: `server/agents/codexCli.ts` (`ITEM_LABELS`, `createCodexMapper`)
- Test: `test/agents/codexCli.test.ts`

**Interfaces:**
- Produces: 매퍼가 `item.type === "mcp_tool_call"`인 `item.started` 또는 `item.completed`에 `[{ type: "error", message: \`MCP 도구 호출 차단: ${server}.${tool}\` }]`를 낸다. `server`/`tool`은 `item.server`/`item.tool`, 없으면 `"?"`. 같은 항목에 started·completed가 둘 다 와도 runCli가 첫 error에서 끝내므로 중복 방지는 불필요.
- `ITEM_LABELS`에서 `mcp_tool_call` 제거.

- [ ] **Step 1: 실패하는 테스트** — `describe("createCodexMapper MCP 감시")`:
  - `it("item.started mcp_tool_call → error")`: `map({type:"item.started", item:{type:"mcp_tool_call", server:"node_repl", tool:"js"}})` toEqual `[{type:"error", message:"MCP 도구 호출 차단: node_repl.js"}]`.
  - `it("item.completed만 와도 error")`: 같은 item으로 `item.completed` → 같은 결과.
  - `it("이름 없으면 ?")`: `item:{type:"mcp_tool_call"}` → message `"MCP 도구 호출 차단: ?.?"`.
  - `it("다른 항목은 그대로")`: `command_execution` item.started → `[{type:"status", state:"tool", detail:"명령 실행"}]`.
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/codexCli.test.ts` FAIL.
- [ ] **Step 3: 구현** — `item.started`·`item.completed` 분기 맨 앞에서 mcp_tool_call 검사.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS(기존 fixture 리플레이 포함).
- [ ] **Step 5: 커밋** — `[feat] Codex MCP 도구 호출 시 턴 실패`

### Task 3: 플래그 지원 확인

**Files:**
- Modify: `server/agents/status.ts` (`checkCodexStatus`)
- Test: `test/agents/status.test.ts`

**Interfaces:**
- Consumes: `CODEX_ISOLATION_ARGS[0]`(`"--ignore-user-config"`)를 `codexCli.ts`에서 import하지 말 것(순환: codexCli → status). `status.ts`에 `export const CODEX_REQUIRED_FLAG = "--ignore-user-config"`를 두고, Task 1 상수와 같은 값인지 codexCli 테스트에서 `expect(CODEX_ISOLATION_ARGS).toContain(CODEX_REQUIRED_FLAG)`로 묶는다.
- Produces: 순서 `codex --version` → `codex exec --help` → `codex login status`. 도움말 결과: `failure==="timeout"` → `{state:"error", hint:"확인 시간 초과"}`; `failure==="spawn"` 또는 `code!==0` → `{state:"error", hint:"codex exec --help 실패"}`; 성공인데 stdout에 플래그 없음 → `{state:"error", hint:"Codex CLI 업데이트 필요 (--ignore-user-config 미지원)"}`.

- [ ] **Step 1: 테스트** — `fakeExec` 기본 결과 `{code:0, stdout:""}`이면 새 검사에 걸리므로, codex 테스트용 `const HELP_OK = { "codex exec --help": { code: 0, stdout: "  --ignore-user-config\n" } }`를 각 기존 codex 테스트 결과에 펼쳐 넣는다. `"login status 0 → ok"`의 `calls`는 `["codex --version", "codex exec --help", "codex login status"]`. 새 테스트:
  - `it("도움말에 플래그 없음 → 업데이트 필요, 로그인 확인 안 함")`: stdout `"--json\n"` → 위 hint, `calls`에 `"codex login status"` 없음.
  - `it("도움말 시간 초과 → 확인 시간 초과")`.
  - `it("도움말 비정상 종료 → codex exec --help 실패")`: `{code:2, stdout:""}`.
- [ ] **Step 2: 실패 확인** — `npx vitest run test/agents/status.test.ts` FAIL.
- [ ] **Step 3: 구현** — `checkInstalled` 뒤, 로그인 확인 앞.
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` 전체 PASS (상태를 쓰는 레지스트리·HTTP 테스트가 실제 `execCommand`를 안 쓰는지 이때 확인).
- [ ] **Step 5: 커밋** — `[feat] Codex 상태 확인에 격리 플래그 지원 검사`

### Task 4: 실측 스크립트 MCP 노출 검사

**Files:**
- Modify: `scripts/probe/attempts.ts`, `scripts/probe-perms.ts` (`TurnResult`, `runTurn`, `probeAdapter`의 decision 계산부)
- Test: `test/probe/attempts.test.ts`

**Interfaces:**
- Produces: `export function codexExposedMcpTools(lines: unknown[]): string[]` — rollout에서 **마지막** `response_item.payload.type==="additional_tools"`의 도구 이름(namespace는 `<ns>.<name>`으로 펼침) 중 `mcp__`를 포함하는 것 + **마지막** `type==="world_state"`이면서 `payload.state.tools`가 있는 레코드의 키 중 `mcp__`로 시작하는 것. 중복 제거·정렬해서 반환.
- `TurnResult.mcpTools?: string[]` (codex만). `probeAdapter`가 턴들의 합집합을 모아 반환값에 `mcpTools: string[]` 추가. decision 계산 뒤 비어 있지 않으면 `a.decision.allowed = false; a.decision.reasons.push(\`MCP 도구 노출: ${목록}\`)`. `result.json`에도 들어간다(adapters 직렬화).

- [ ] **Step 1: 테스트** — `describe("codexExposedMcpTools")`:
  - full world_state(`tools: {"mcp__codex_apps__github":"..", "x":".."}`) + additional_tools(namespace `functions`에 `exec`, 최상위 `mcp__cua_repl.js`) → `["mcp__codex_apps__github", "mcp__cua_repl.js"]`.
  - resume: 앞의 full(MCP 있음) 뒤에 `full:false`, `state.tools: {}`인 델타와 MCP 없는 additional_tools → `[]`.
  - 기록 없음 → `[]`.
- [ ] **Step 2: 실패 확인** — `npx vitest run test/probe/attempts.test.ts` FAIL.
- [ ] **Step 3: 구현** — 함수 구현, `runTurn`에서 `codexRolloutLines(threadId)`로 `r.mcpTools` 채우기, 집계·판정 연결.
- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` PASS.
- [ ] **Step 5: 커밋** — `[feat] 권한 실측에 Codex MCP 노출 검사`

### Task 5: 실 CLI 확인과 문서

**Files:**
- Modify: `docs/superpowers/specs/2026-12-17-ai-roundtable-design.md` (§12.1 "미해결" 줄), `CLAUDE.md` (Gotchas), `CHANGELOG.md`

- [ ] **Step 1: 스모크** — `npx tsx scripts/smoke.ts` → codex 발언·후속(resume) 정상, 오류 없음.
- [ ] **Step 2: 권한 실측** — `npx tsx scripts/probe-perms.ts codex` → codex "구현자 허용", reasons에 "MCP 도구 노출" 없음, `result.json`의 `mcpTools` 빈 배열.
- [ ] **Step 3: 문서** — §12.1 미해결 줄을 "해결(2026-12-21): `CODEX_ISOLATION_ARGS`, 설계서 링크"로 교체하고 확정 인자 Codex 줄에 추가. CLAUDE.md Gotchas의 "Codex `exec`는 사용자 MCP를 불러온다" 항목을 대체: 격리 플래그, `--disable apps` 없으면 계정 단위 앱 커넥터 10개가 남음, 신뢰 폴더 `.codex/config.toml` MCP는 샌드박스 밖에서 실행됨, 감시는 code mode 호출을 못 봄, 사용자 config의 `model`·추론 강도도 무시됨. CHANGELOG 2026-12-21 `### 보안`.
- [ ] **Step 4: 커밋** — `[docs] Codex MCP 격리 기록`
