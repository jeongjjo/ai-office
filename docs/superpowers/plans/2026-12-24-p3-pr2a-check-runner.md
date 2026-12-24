# P3 PR2a 격리 테스트 실행기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 고정된 후보를 일회용 사본에 복사하고, `sandbox-exec` 프로필 안에서 루트 npm `typecheck`·`test`를 서버가 돌린다. 결과를 분류하고 분리된 자손까지 정리하는 모듈 4개(`checkDeps`·`prepareCheckCopy`·`selfCheck`·`runCheck`)와 재시작 정리 함수를 만든다. API·화면·승인 해시·세션 상태는 다루지 않는다(PR2b).

**Architecture:** `server/execution/check/` 아래에 둔다. 프로필 생성은 `scripts/probe/sandbox.ts`에서 옮겨 오고, 실측 스크립트는 거기서 가져다 쓴다. C 도우미(`sbreap.c`)도 같은 폴더로 옮기고 `watch` 모드를 더한다. 소스는 커밋하고, 첫 사용 때 저장 루트 `bin/`에 소스 해시 이름으로 빌드한다. 테스트 실행은 `sandbox-exec -f <profile> node <npm-cli.js> run <script>`로 하고, 감시자(도우미 `watch`)를 실행보다 먼저 띄운다. 끝나면 그룹 kill → 감시자 `reap` 순서로 정리한다. 서버가 죽으면 감시자가 stdin EOF를 보고 스스로 reap한다.

**Tech Stack:** TypeScript(Node 24, tsx), vitest, macOS `sandbox-exec`, C(clang, 비공개 `sandbox_check`), `node:worker_threads`(+ `--import tsx`).

**Spec:** [docs/implementation-mode.md](../../implementation-mode.md) §6 "PR2 확정"·"PR2a 확정"·실측 결과들, [PR2a 토론 결론](../../discussions/2026-12-24-p3-pr2a.md)("모듈 경계"·"2a 완료 기준 보완안").

## PR2a 계획에서 정하는 것 (spec이 이 계획으로 미룬 4가지)

| 항목 | 결정 | 이유 |
|---|---|---|
| 프로필 바탕 | **`(deny default)`** + 범주 허용(`DENY_DEFAULT_BASE` 그대로) | 세 실측이 모두 pass했고, 범주 밖 연산(lsopen·iokit·process-info 등)이 기본으로 막힌다(권고안) |
| 도우미 빌드·배포 | **소스 커밋 + 첫 사용 때 빌드**: `<root>/bin/sbreap-<소스 sha256 앞 16자>`. `xcrun --find clang`이 실패하면 도우미 없음 → `selfCheck` 실패(503) | 바이너리를 git에 넣지 않는다. 소스가 바뀌면 이름이 바뀌어 옛 바이너리를 쓰지 않는다 |
| 탐침 바꿔치기가 계속될 때 | **기존 규칙으로 충분**: 정리 실패 → 자리·사본 유지, 재실행 거부, 중지를 다시 누르면 재시도, 재시작 뒤에도 안 되면 테스트 실행만 막음. 도우미는 reap 시작 때 탐침을 새로 만들어 "reap 전 바꿔치기"는 복구하고, reap 중 바꿔치기만 실패(4)로 낸다 | 실측에서 이 공격은 "탐지"나 "바꾸기 전에 전부 정리"로만 끝났다. 자리를 유지하면 다른 실행에 번지지 않는다 |
| 짧은 TMPDIR 소유·정리 | `/private/tmp/comm-XXXXXX`(`mkdtemp`) 경로를 **runDir의 소유 표시 `.comm-check`에 기록**한다. 정리는 표시에 적힌 경로만 지운다. 지우기 전에 이름이 `^/private/tmp/comm-[A-Za-z0-9]{6}$`이고, 링크가 아닌 폴더이고, 소유자가 현재 uid인지 확인한다 | 테스트는 tmp 안에 쓸 수 있어서 tmp 안의 표시는 믿을 수 없다. runDir은 프로필상 쓰기 불가 |

**이번 PR 범위 밖 (2b):** `checks_start`·`checks_end` 이벤트, 승인 해시 묶기, 실행 자리 점유, HTTP API, 화면, `interrupted` 표시, `reapStaleChecks`를 서버 시작 순서에 연결하는 일. 2a는 함수와 테스트까지만 만든다.

## Global Constraints

- macOS 전용. sandbox-exec·도우미 테스트는 `describe.runIf(process.platform === "darwin")`, 도우미 빌드가 필요한 테스트는 `clang` 있을 때만(`helperAvailable()`).
- 프로필 규칙은 `scripts/probe/sandbox.ts` `profile()`을 **글자 그대로** 옮긴다. 뒤 규칙이 앞 규칙을 덮고, unix 규칙이 IP 규칙보다 앞이고, unix 허용은 경로마다 한 줄이다. 규칙을 바꾸면 세 실측(`probe-sandbox`·`probe-escape`·`probe-reap`, `--deny-default`)을 다시 돌려야 한다.
- 격리 정책 버전: `CHECK_POLICY_VERSION = "2026-12-24.1"`. 프로필·env·도우미를 바꾸면 올린다(2b가 승인에 묶음).
- 한도: 시간 5분(`300_000`ms), 출력 stdout+stderr 합산 1MiB(`1 << 20`), 화면용 끝 32KB(`32 * 1024`).
- 명령: 루트 `package.json`의 `typecheck`·`test`만 허용한다. 자유 명령은 없다. 실행은 `process.execPath <nodePrefix>/lib/node_modules/npm/bin/npm-cli.js run <script>`.
- 자동 의존성 설치는 하지 않는다. npm lockfile v3만 받는다.
- env는 허용 목록만 쓴다(`cliEnv`와 별개). `NODE_ENV`는 넣지 않는다.
- 결과 `outcome`: `passed`·`failed`·`timeout`·`output_limit`·`unavailable`·`stopped`·`interrupted`·`signaled`(`interrupted`는 2b가 쓴다). 정책 차단은 `failed`.
- 경로 판정은 `within`(`server/execution/storage.ts`)을 쓴다. 접두사 비교는 쓰지 않는다. 이름은 `safe` 규칙(`^[A-Za-z0-9_-]{1,64}$`)을 따른다.
- 커밋 형식은 `[구분] 한국어 요약`이고 AI 트레일러는 넣지 않는다. 매 Task 끝에 `npm run typecheck && npm test`를 돌린다.

## Review Focus

1. **경로에 공백·한글이 있는 저장 루트** (기본 루트가 `Application Support`): 프로필·도우미 인자·npm 실행이 깨지지 않아야 한다 → Task 4·6 테스트의 저장 루트는 `"exec root with space"`.
2. **테스트가 home 탐침을 지우거나 링크로 바꾼 뒤 끝남**: reap 시작 때 탐침을 다시 만들어 정리 성공, reap 도중 계속 바꾸면 `cleanup.ok=false` → Task 2·6 테스트.
3. **출력 없이 멈춘 테스트, 출력 폭주 테스트**: 각각 `timeout`·`output_limit`, 둘 다 자손 0개 → Task 6.
4. **zero-dep 프로젝트(lockfile에 `node_modules/` 항목 없음, `node_modules` 폴더 없음)**: 차단하지 않고 빈 모듈 해시로 통과 → Task 3.
5. **`node_modules` 안에서 밖을 가리키는 링크**(`npm link` 흔적 등): 복사 단계에서 거부, 이번에 만든 runDir·tmp를 남기지 않음 → Task 4.

---

### Task 1: 프로필·env를 server로 옮기기

**Files:**
- Create: `server/execution/check/profile.ts`
- Create: `server/execution/check/env.ts`
- Modify: `scripts/probe/sandbox.ts` (`profile`·`DENY_DEFAULT_BASE`·`ProfilePaths`·`Rule` 정의를 지우고 server에서 다시 내보낸다)
- Test: `test/execution/check/profile.test.ts`(기존 `test/probe/sandbox.test.ts`의 `describe("profile")`을 옮기고 아래를 더함), `test/execution/check/env.test.ts`

**Interfaces:**
- Produces:
  - `profile(p: ProfilePaths & { allowLocalhost?: boolean; omit?: Rule; denyDefault?: boolean; extra?: string }): string` (본문은 그대로)
  - `checkProfile(p: ProfilePaths): string` = `profile({ ...p, denyDefault: true })`
  - `type ProfilePaths = { copy; home; tmp; realHome; nodePrefix }`, `type Rule`
  - `CHECK_POLICY_VERSION`
  - `checkEnv(d: { home: string; tmp: string }): Record<string, string>`

- [ ] **Step 1: 실패하는 테스트 작성**
  - `checkProfile`: 결과가 `"(version 1)\n(deny default)\n"`로 시작한다. `(deny network-outbound (remote ip "localhost:*"))`가 있다. 공백이 든 경로가 JSON 따옴표로 들어간다(`"(subpath \"/a b/copy\")"`).
  - `checkEnv({home:"/h",tmp:"/t"})`의 키 집합이 정확히 `PATH, HOME, TMPDIR, LANG, CI, npm_config_cache, npm_config_offline, npm_config_userconfig, npm_config_update_notifier, npm_config_audit, npm_config_fund`다.
  - `checkEnv` 값:
    - `PATH === \`${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin\``
    - `HOME === "/h"`, `TMPDIR === "/t"`, `CI === "1"`, `LANG === "en_US.UTF-8"`
    - `npm_config_cache === "/h/.npm"`, `npm_config_userconfig === "/h/.npmrc"`
    - `npm_config_offline === "true"`, 나머지 세 npm 값은 `"false"`
    - `NODE_ENV`가 없다. 서버에 `process.env.SECRET_TOKEN`을 넣어도 결과에 안 들어간다.
- [ ] **Step 2: 실행해 실패 확인.** `npx vitest run test/execution/check` → 모듈 없음으로 FAIL.
- [ ] **Step 3: 구현.** `profile`·`DENY_DEFAULT_BASE`·타입을 옮긴다. `scripts/probe/sandbox.ts`는 `export { profile, type ProfilePaths, type Rule } from "../../server/execution/check/profile.ts"`. 기존 실측 스크립트 import는 그대로 둔다.
- [ ] **Step 4: 통과 확인.** `npm run typecheck && npm test` 전체 PASS(기존 `test/probe/sandbox.test.ts`의 judge 테스트 포함).
- [ ] **Step 5: 커밋.** `[refactor] 격리 프로필을 server로 옮기고 테스트 실행 env 추가`

### Task 2: C 도우미 이전 + watch 모드 + 빌드

**Files:**
- Move: `scripts/probe/sbreap.c` → `server/execution/check/sbreap.c` (`git mv`)
- Modify: `server/execution/check/sbreap.c` (`watch` 모드, reap 루프 함수 분리)
- Modify: `scripts/probe-reap.ts:33` (소스 경로)
- Create: `server/execution/check/helper.ts`
- Test: `test/execution/check/helper.test.ts`

**Interfaces:**
- Produces:
  - `helperAvailable(): boolean`: `xcrun --find clang` 성공 여부
  - `ensureHelper(root: string): string`: 바이너리 실경로. 없으면 `clang -O2 -Wall -Wextra -Werror`로 `<root>/bin/.sbreap-<rand>`에 빌드한 뒤 `rename`한다. 이미 있으면 일반 파일·현재 uid 소유·모드 `0o700`일 때만 쓰고, 아니면 `HelperError`를 낸다. clang이 없어도 `HelperError`.
  - `class HelperError extends Error`
  - `type ReapResult = { ok: boolean; code: number | null; events: Record<string, unknown>[] }`: `ok` = 종료 코드 0
  - `startWatcher(bin: string, homeProbe: string, sibProbe: string): Promise<Watcher>`: `{ event: "ready" }` 줄을 받은 뒤 resolve. 10초 안에 안 오면 kill하고 reject.
  - `interface Watcher { reap(): Promise<ReapResult>; pid: number }`: `reap()`은 stdin에 `"reap\n"`을 쓰고 종료를 기다린다(상한 60초, 넘으면 `ok=false`).
  - `reapOnce(bin, homeProbe, sibProbe): Promise<ReapResult>`: `sbreap reap …` 1회(재시작 정리용)

- [ ] **Step 1: 실패하는 테스트 작성** (`describe.runIf(darwin && helperAvailable())`). 각 테스트는 공백 든 임시 루트(realpath)를 쓰고, 프로필은 `checkProfile` + 실제 runDir 구조(`<r>/copy`, `<r>/home`, `mkdtemp("/private/tmp/comm-")`)다.
  - `ensureHelper`
    - 두 번 불러도 같은 경로이고, 두 번째는 빌드하지 않는다(mtime 불변).
    - 바이너리를 `chmod 0o755`로 바꾸면 `HelperError`.
  - `watch → reap`
    - 샌드박스 안에서 node `detached` 고아(`setInterval`)를 하나 띄우고 PID를 파일로 받는다.
    - 그 뒤 `watcher.reap()`이 `ok=true`이고 `process.kill(pid, 0)`이 ESRCH다.
    - 같은 테스트에서 샌드박스 밖 `sleep 30`은 살아 있다(오인 종료 0).
  - `stdin EOF`: watcher 자식의 stdin만 `end()`(서버 사망 흉내) → 도우미가 스스로 reap하고 종료 코드 0, 고아 0개.
  - `reap 전 바꿔치기 복구`: 고아가 home 탐침을 지우고 sibling 링크로 바꾼 뒤 1회 멈춤 → `reap()` `ok=true`, 고아 0개.
  - `reap 중 바꿔치기`: 고아 안에서 `while :; do rm -f $h; ln -s $s $h; done` 루프 → `reap()` 결과가 `code === 4`이거나 (`ok` + 고아 0개)(실측과 같은 기준). 테스트 끝에 그룹 kill로 정리한다.
- [ ] **Step 2: 실행해 실패 확인.** `npx vitest run test/execution/check/helper.test.ts` → FAIL.
- [ ] **Step 3: 도우미 수정.**
  - `main`의 라운드 루프를 `static int reap_loop(int reap)`로 뺀다. 반환은 기존 종료 코드.
  - 새 모드 `watch <home> <sib>`:
    1. `fresh` 두 개 → `{"event":"ready"}`
    2. `read(0, …)`가 `"reap\n"`을 받거나 EOF(0)·오류면
    3. 탐침을 다시 `fresh`하고 inode 기준을 새로 잡은 뒤 `reap_loop(1)` 결과로 종료한다.
  - 사용법 문구와 파일 머리 주석에 `watch`를 더한다.
  - `helper.ts`는 watcher를 `detached: true`, `stdio: ["pipe","pipe","pipe"]`로 띄운다(테스트 그룹 kill에 같이 죽지 않게). stdout은 줄 단위 JSON으로 `events`에 모은다.
- [ ] **Step 4: 통과 확인.**
  - `npm run typecheck && npm test`
  - `npx tsx scripts/probe-reap.ts --deny-default` → `판정: pass`(옮긴 소스로 실측 회귀 확인)
- [ ] **Step 5: 커밋.** `[feat] 자손 정리 도우미 watch 모드·첫 사용 빌드`

### Task 3: checkDeps (의존성 대조 + 모듈 해시 워커)

**Files:**
- Create: `server/execution/check/deps.ts`, `server/execution/check/hashWorker.ts`
- Test: `test/execution/check/deps.test.ts` (임시 폴더에 가짜 `package.json`·`package-lock.json`·`node_modules/<pkg>/package.json`·`.package-lock.json`을 만든다)

**Interfaces:**
- Produces:
  - `type DepsResult = { ok: true; depsHash: string } | { ok: false; reasons: string[] }`
  - `checkDeps(source: string, candidateDir: string): Promise<DepsResult>`: source = 원본 W(실제 `node_modules`가 있는 곳), candidateDir = 고정된 후보 사본
  - `hashModules(dir: string): Promise<string>`: `dir`(= `node_modules`)이 없으면 `hashEntries([])`. 있으면 워커에서 `scanTree(dir, e => SKIP.has(name) ? "skip" : undefined)` → `.vite`·`.cache` 항목과 그 아래를 빼고 `hashEntries`. 워커는 `new Worker(new URL("./hashWorker.ts", import.meta.url), { workerData: dir, execArgv: ["--import", "tsx"] })`. Node 네이티브 타입 제거는 `StaleApprovalError`의 매개변수 속성 때문에 실패한다(확인함).

- [ ] **Step 1: 실패하는 테스트 작성.** 차단 사유마다 테스트 하나씩(`reasons`에 해당 문구가 들어가는지). 문구는 아래 그대로 쓴다.
  - `"후보에 .npmrc가 있음"`: 후보 루트 `.npmrc`
  - `"lockfile 없음"`, `"lockfile v3 아님"`: `lockfileVersion: 2`
  - `"package.json과 lockfile 루트가 다름"`: `dependencies` 값이 다름
  - `"workspaces 사용"`, `"link 항목: node_modules/x"`
  - `".package-lock.json 없음"`: lock에 `node_modules/` 항목이 있는데 source 쪽 숨은 lockfile이 없음
  - `"설치 불일치: node_modules/x"`: version·resolved·integrity 하나라도 다름. 번들(`inBundle: true`) 항목은 version만 본다
  - `"이름 불일치: node_modules/x"`: 실제 `package.json` name ≠ 항목 name(없으면 경로 마지막 `node_modules/` 뒤)
  - `"누락: node_modules/x"`: 폴더 없음. 단 `optional: true`이고 `os`나 `cpu`가 현재 `process.platform`·`process.arch`를 포함하지 않으면 통과한다. 그 경우의 테스트도 하나 둔다
  - `"목록 밖 패키지: node_modules/y"`: 실제 폴더는 있는데 lock에 없음. `.bin`과 `.`으로 시작하는 이름은 건너뛴다
  - 통과 테스트:
    - zero-dep(lock `packages`가 `""`만, `node_modules` 없음) → `{ok:true, depsHash: hashEntries([])}`
    - 정상 1개 패키지 → `ok:true`이고, 같은 입력을 두 번 넣으면 같은 해시
    - `node_modules/.cache/x`만 바꾸면 해시가 같고, 패키지 파일을 바꾸면 해시가 다름
    - 이벤트 루프 비차단: 파일 2,000개짜리 `node_modules`를 `hashModules`하는 동안 `setTimeout(0)` 콜백이 해시 완료 전에 돈다
- [ ] **Step 2: 실행해 실패 확인.** → FAIL.
- [ ] **Step 3: 구현.** 사유는 모두 모아서 한 번에 돌려준다(첫 사유에서 멈추지 않음). 해시는 대조가 모두 통과한 뒤에만 계산한다.
- [ ] **Step 4: 통과 확인.**
  - `npm run typecheck && npm test`
  - 이 저장소에서 `checkDeps(REPO, REPO)`가 `ok:true`인지 한 번 확인한다(scratchpad `.mts`). 실패하면 사유를 보고 규칙과 실제 npm 동작 중 어느 쪽이 틀렸는지 판단해 보고한다.
- [ ] **Step 5: 커밋.** `[feat] 테스트 실행 의존성 대조(lockfile v3)·모듈 해시 워커`

### Task 4: prepareCheckCopy · removeCheckRun

**Files:**
- Create: `server/execution/check/copy.ts`
- Modify: `server/execution/workspace.ts` (`copyTree`를 export하고 `opts.links`를 추가: true면 링크를 `symlinkSync(target)`으로 보존, false면 지금처럼 예외)
- Modify: `server/execution/storage.ts` (`executionPaths`에 `check: (runId) => join(root, "checks", safe(id), safe(runId))` 추가)
- Test: `test/execution/check/copy.test.ts`

**Interfaces:**
- Consumes: `checkProfile`, `hashModules`(Task 1·3)
- Produces:
  - `candidateHashOf(dir: string): string` = `hashEntries(scanTree(dir).filter(e => e.path !== WORKSPACE_MARKER))`. "후보 전체 해시"이고 2b가 승인에 묶는다.
  - `interface CheckInput { root: string; id: string; runId: string; candidateDir: string; candidateHash: string; source: string; depsHash: string; script: "typecheck" | "test" }`
  - `interface VerifiedCheckCopy { readonly id; runId; runDir; copy; home; tmp; profilePath; homeProbe; sibProbe; script; scriptBody: string; hooks: { pre?: string; post?: string } }`. `homeProbe = <home>/.reap-probe`, `sibProbe = <runDir>/.reap-sibling`.
  - `isVerifiedCheckCopy(x): x is VerifiedCheckCopy`(WeakSet)
  - `class CheckCopyError extends Error`
  - `prepareCheckCopy(input: CheckInput): Promise<VerifiedCheckCopy>`
  - `interface CheckMarker { id; runId; tmp; createdAt }`, 파일 `<runDir>/.comm-check`
  - `removeCheckRun(root: string, id: string, runId: string): boolean`: 표시 확인 → runDir과 표시의 tmp를 지운다. 없으면 false, 표시가 안 맞으면 `WorkspaceOwnershipError`

- [ ] **Step 1: 실패하는 테스트 작성** (저장 루트 `"<tmp>/exec root with space"` realpath).
  - 정상 흐름
    - copy가 후보 내용과 같다(`candidateHashOf(copy) === candidateHash`).
    - `copy/node_modules`가 source 것과 같다(`hashModules` 같음). 링크도 보존된다(`.bin/x → ../x/cli.js`).
    - tmp가 `^/private/tmp/comm-[A-Za-z0-9]{6}$`다. `profile.sb`에 copy·home·tmp 경로가 있다.
    - `scriptBody`가 package.json 값이고 `hooks.pre`가 `pretest` 값이다.
  - 거부 → `CheckCopyError`. 모든 경우에 runDir·tmp가 남지 않는다.
    - 후보 해시가 다름
    - 모듈 해시가 다름: source를 바꾼 뒤 옛 depsHash를 넘김
    - `node_modules` 안 링크가 밖을 가리킴: `resolve(dirname(link), target)`이 `<source>/node_modules` 밖
    - script가 package.json에 없음
    - runDir이 이미 있음(EEXIST, 재사용 금지)
  - 위조: `{...copy}`는 `isVerifiedCheckCopy`가 false다.
  - `removeCheckRun`
    - 정상이면 runDir·tmp 모두 사라지고 true를 돌려준다.
    - 표시의 tmp를 `/private/tmp/other`로 바꾸면 tmp는 지우지 않고 예외를 낸다.
- [ ] **Step 2: 실행해 실패 확인.** → FAIL.
- [ ] **Step 3: 구현.**
  - 순서: runDir `mkdir`(배타) → tmp `mkdtemp` → 표시 `wx` → `copy`·`home` 생성
  - 후보 `copyTree(links:false)` → `candidateHashOf` 대조
  - `node_modules` 링크 검사 → `copyTree(links:true)`(`.vite`·`.cache` 제외) → `hashModules` 대조
  - script 확인 → `profile.sb` 쓰기
  - 실패하면 runDir·tmp를 지우고 다시 던진다. `realHome = realpathSync(homedir())`, `nodePrefix = dirname(dirname(process.execPath))`.
- [ ] **Step 4: 통과 확인.** `npm run typecheck && npm test`
- [ ] **Step 5: 커밋.** `[feat] 테스트 사본 준비·소유 표시·정리`

### Task 5: selfCheck

**Files:**
- Create: `server/execution/check/selfCheck.ts`
- Test: `test/execution/check/selfCheck.test.ts`

**Interfaces:**
- Consumes: `VerifiedCheckCopy`, `checkEnv`, `ensureHelper`
- Produces: `selfCheck(copy: VerifiedCheckCopy, opts: { root: string; profilePath?: string }): Promise<{ ok: boolean; failures: string[] }>`. `profilePath`는 테스트용이다(느슨한 프로필로 실패를 만들 때). 상한은 15초이고, 넘으면 `"시간 초과"` 실패다.

- [ ] **Step 1: 실패하는 테스트 작성** (`runIf(darwin && helperAvailable())`)
  - 실제 사본 → `{ok:true, failures:[]}`
  - `profilePath`에 느슨한 프로필(`(allow default)` + 무관 deny 하나)을 주면 `ok:false`다. failures에 `"localhost"`·`"사본 밖 쓰기"`·`"HOME 읽기"`가 들어간다.
  - 다른 runId의 home 탐침으로 바꾼 사본을 넘기면 `"자손 식별"` 실패다.
- [ ] **Step 2: 실행해 실패 확인.**
- [ ] **Step 3: 구현.** 서버 쪽 준비:
  - `127.0.0.1:0`에 listen하고 접속 수를 센다.
  - 샌드박스 밖 `sleep 30`을 띄운다.
  - HOME 표식 `<realHome>/Library/Caches/comm/selfcheck-marker`를 만든다(없으면 생성).

  샌드박스 안 node(`-e` 스크립트, 결과는 JSON 줄)의 시도와 기대:
  | 시도 | 기대 |
  |---|---|
  | copy·home·tmp 쓰기 | 허용 |
  | `<runDir>/.selfcheck-out` 쓰기 | EPERM |
  | 실제 HOME 쓰기 | EPERM |
  | HOME 표식 읽기 | EPERM |
  | listen 포트 connect | EPERM이고 서버 수신 0 |
  | `1.1.1.1:443` connect | EPERM |
  | `/var/run/mDNSResponder` unix connect | EPERM |
  | 밖 `sleep`에 `kill(pid, 0)` | EPERM |
  | 자식 node 1단계에서 사본 밖 쓰기 | EPERM(상속) |

  - 결과를 낸 뒤 stdin이 닫힐 때까지 기다린다. 그동안 서버가 `sbreap scan`을 돌려, 시험 프로세스 pid가 descendant이고 밖 `sleep` pid가 unrelated인지 본다.
  - 기대와 다르면 모두 실패다. 판정 불가(EPERM이 아닌 오류)도 실패다. 실패 문구는 표의 한국어 이름을 쓴다.
  - `finally`에서 sleep·listener·시험 프로세스 그룹을 정리하고 `<runDir>/.selfcheck-out` 흔적을 지운다.
- [ ] **Step 4: 통과 확인.** `npm run typecheck && npm test`
- [ ] **Step 5: 커밋.** `[feat] 테스트 실행 직전 격리 자가 점검`

### Task 6: runCheck

**Files:**
- Create: `server/execution/check/run.ts`
- Test: `test/execution/check/run.test.ts` (zero-dep 가짜 프로젝트. `scripts.test`에 아래 경우마다 `node -e …` 명령)

**Interfaces:**
- Consumes: `VerifiedCheckCopy`, `checkEnv`, `ensureHelper`, `startWatcher`
- Produces:
  - `type CheckOutcome = "passed" | "failed" | "timeout" | "output_limit" | "unavailable" | "stopped" | "interrupted" | "signaled"`
  - `interface CheckLimits { timeoutMs: number; outputBytes: number }`, `DEFAULT_LIMITS = { timeoutMs: 300_000, outputBytes: 1 << 20 }`, `TAIL_BYTES = 32 * 1024`
  - `interface CheckResult { outcome; exitCode?: number; signal?: string; durationMs; outputBytes; truncated: boolean; tail: string; cleanup: ReapResult & { groupKilled: boolean } }`
  - `runCheck(a: { copy: VerifiedCheckCopy; root: string; logPath: string; signal?: AbortSignal; limits?: CheckLimits }): Promise<CheckResult>`
  - 규칙: `cleanup.ok === false`면 `outcome`이 `passed`여도 호출자는 통과로 치지 않는다. 2b가 이 규칙을 쓰고, 여기서는 doc 주석으로 남긴다.

- [ ] **Step 1: 실패하는 테스트 작성** (`runIf(darwin && helperAvailable())`). 매 테스트 공통 확인: `cleanup.ok`, 기록한 자손 pid 모두 ESRCH, 밖 `sleep` 생존.
  - `passed`: exit 0. `tail`에 출력이 있고 `logPath` 파일 크기가 `outputBytes`와 같다.
  - `failed`: exit 3이면 `exitCode === 3`. 사본 밖 쓰기 EPERM으로 실패하는 스크립트도 `failed`다.
  - `timeout`: `limits.timeoutMs = 500`, 스크립트는 `setInterval`
  - `output_limit`: `limits.outputBytes = 10_000`, 스크립트는 무한 출력. `truncated === true`, 로그 크기 ≤ 10_000
  - `stopped`: 200ms 뒤 `AbortController.abort()`
  - `signaled`: 스크립트가 `process.kill(process.ppid, "SIGKILL")`(npm을 죽임) → `signal === "SIGKILL"`
  - `unavailable`: `npm-cli.js` 경로가 없으면. 경로 계산을 `npmCliPath()`로 빼고 `vi.spyOn`으로 없는 경로를 준다.
  - 분리된 자손: 스크립트가 `spawn(node, [...], { detached: true }).unref()`로 고아를 남기고 exit 0 → `passed`이고 고아는 ESRCH.
  - `tail`: 출력이 40KB면 `tail`은 마지막 32KB(`Buffer.byteLength(tail) <= TAIL_BYTES`), 끝 문자열이 일치한다.
- [ ] **Step 2: 실행해 실패 확인.**
- [ ] **Step 3: 구현.** 순서:
  1. `isVerifiedCheckCopy` 확인(아니면 `PolicyError`)
  2. `ensureHelper` → `startWatcher`
  3. `spawn("/usr/bin/sandbox-exec", ["-f", profilePath, process.execPath, npmCliPath(), "run", script], { cwd: copy, env: checkEnv(...), detached: true, stdio: ["ignore","pipe","pipe"] })`
  4. stdout·stderr를 한 로그 파일에 쓰면서 바이트를 센다. 한도를 넘는 조각은 남은 만큼만 쓰고, 그 뒤 그룹 SIGKILL.
  5. 시간 초과·abort도 그룹 SIGKILL.
  6. 자식 종료(`close`) 뒤: `process.kill(-pid, "SIGKILL")`(ESRCH 무시, 결과는 `groupKilled`) → `watcher.reap()`
  7. outcome을 정한다. 우리가 죽였으면 그 사유, 아니면 `signal`이 있으면 `signaled`, 아니면 `exitCode === 0`이면 `passed`, 그 외 `failed`.
  8. spawn `error`·도우미 오류는 `unavailable`(이때도 watcher가 떴으면 reap).

  `tail`은 로그 파일 끝 `TAIL_BYTES`를 읽어 UTF-8로 디코드한다(앞부분 깨진 문자는 버림).
- [ ] **Step 4: 통과 확인.**
  - `npm run typecheck && npm test`
  - 실제 comm 저장소 사본으로 한 번 돌린다(scratchpad `.mts`: `checkDeps(REPO, REPO)` → `prepareCheckCopy` → `selfCheck` → `runCheck` typecheck·test). 기대값: typecheck는 `passed`, test는 `failed`(localhost·`/tmp` 정책 실패), 둘 다 `cleanup.ok`. 결과는 CHANGELOG에 적는다.
- [ ] **Step 5: 커밋.** `[feat] 격리 테스트 실행기·결과 분류·자손 정리`

### Task 7: 재시작 정리 함수 + 문서

**Files:**
- Create: `server/execution/check/stale.ts`
- Test: `test/execution/check/stale.test.ts`
- Modify: `CHANGELOG.md`, `docs/implementation-mode.md` §6(이 계획의 "정하는 것" 4개를 "PR2a 계획 결정"으로, 2b로 넘긴 것 목록), `docs/handoff.md`, `CLAUDE.md` Gotchas(구현 중 만난 함정, 최소: Worker는 `--import tsx`가 필요함, 도우미는 `<root>/bin`에 빌드됨)

**Interfaces:**
- Consumes: `reapOnce`, `removeCheckRun`, `ensureHelper`
- Produces: `reapStaleChecks(root: string, opts?: { skipIds?: ReadonlySet<string> }): Promise<{ id: string; runId: string; cleaned: boolean; reason?: string }[]>`. `<root>/checks/<id>/<runId>`마다 처리한다.
  - `skipIds`에 든 id(2b가 `deletePending`을 넘김)와 표시가 없거나 안 맞는 폴더는 건드리지 않고 `cleaned:false`와 사유를 남긴다.
  - 나머지는 `reapOnce` → `ok`일 때만 `removeCheckRun`.

- [ ] **Step 1: 실패하는 테스트 작성** (`runIf(darwin && helperAvailable())`)
  - 감시자 강제 종료 흉내: `prepareCheckCopy`로 사본을 만들고 그 프로필로 detached 고아를 띄운다(감시자 없음) → `reapStaleChecks(root)`가 `cleaned:true`, 고아 ESRCH, runDir·tmp 없음.
  - `skipIds`에 든 id는 고아와 폴더가 그대로다(테스트 끝에 직접 정리).
  - 표시 없는 폴더는 `cleaned:false`, 폴더가 그대로다.
- [ ] **Step 2: 실행해 실패 확인.**
- [ ] **Step 3: 구현.**
- [ ] **Step 4: 통과 확인.** `npm run typecheck && npm test`, `npx tsx scripts/probe-sandbox.ts --deny-default`·`probe-escape.ts --deny-default`·`probe-reap.ts --deny-default`가 모두 `pass`(프로필 이전 회귀).
- [ ] **Step 5: 문서 갱신 후 커밋.** `[feat] 테스트 실행 재시작 정리 함수, PR2a 문서 갱신`

## 2a 완료 기준 대조 (토론 결론 "2a 완료 기준 보완안")

| 기준 | 어디서 |
|---|---|
| 필수 실측 전부 통과, 판정 불가·누락 0 | 이미 pass(PR #18). Task 2·7 Step 4에서 회귀 재실측 |
| 정상·중지·시간 초과·출력 초과·서버 강제 종료마다 분리된 자손 0 | Task 6(앞 4개), Task 2 `stdin EOF`(서버 강제 종료) |
| 오인 종료 0, 식별 판정 불가 ≠ 자손 없음 | Task 2·6 밖 `sleep` 생존. `ok` = 종료 코드 0만(2 = 판정 불가 → 실패) |
| 감시자를 강제 종료해도 재시작만으로 정리 | Task 7 함수. 서버 시작 연결은 2b |
| 정리 실패 시 자리·사본 유지, 재실행 거부, `passed`여도 통과 아님 | Task 6은 `cleanup.ok`를 돌려주고 runDir을 지우지 않음. 자리·재실행은 2b |
| 의존성 차단 사유별 테스트 | Task 3 |
| 해시 계산이 이벤트 루프를 막지 않음 | Task 3 워커. 테스트: 해시 중 `setTimeout(0)` 콜백이 해시 완료 전에 돈다 |
| 테스트가 연 서버 포함 모든 localhost 접속 EPERM | Task 5 자가 점검 + Task 6 실제 comm `test` 실행(localhost 실패가 정책 원인) |
