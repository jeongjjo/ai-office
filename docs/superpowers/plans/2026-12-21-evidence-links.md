# 파일:라인 근거 링크 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 참고 폴더가 있는 세션의 발언·결론 속 인라인 코드 경로(`경로[:시작[-끝]]`)를 클릭하면 앱 안 패널에 그 줄 앞뒤 코드와 "VS Code에서 열기"를 보여준다.

**Architecture:** 클라이언트가 인라인 코드 모양만 보고 링크로 표시(검증 없음) → 클릭 시 `GET /api/sessions/:id/file`가 세션 메타의 `referenceDir` 기준으로 realpath 검증 후 조각을 돌려준다(A안: 클릭할 때 검증). 패널은 App이 소유하고 React context로 `SafeMarkdown`에 열기 함수를 넘긴다.

**Tech Stack:** TypeScript, Fastify 5, React 19, react-markdown 10 + remark-gfm, Vitest(`renderToStaticMarkup`, `app.inject`).

**Spec:** `docs/superpowers/specs/2026-12-21-evidence-links-design.md`

## Global Constraints

- 검증: `npm run typecheck && npm test` 통과. 실제 CLI 호출 없음.
- 기준 폴더는 요청이 아니라 세션 메타 `referenceDir`. 참고 폴더 밖 파일은 한 바이트도 읽지 않는다.
- 파일 내용은 텍스트로만 렌더링(마크다운·HTML 금지). AI 출력 마크다운은 계속 `SafeMarkdown`으로만.
- 상한: 파일 1 MiB(1,048,576 B), 바이너리 판정 앞 8 KiB(8192 B)에 NUL, 강조 앞뒤 20줄, 라인 없으면 앞 200줄, 강조 범위 최대 200줄.
- 전역 `dialog` CSS는 모바일 서랍용 → 새 dialog는 클래스로 덮어쓴다. 화면 전환 기준 760px.
- 커밋 메시지 `[feat] 한국어 요약`, AI 트레일러 금지. 브랜치 `feat/p1-evidence-links`(생성됨).

## Review Focus

- macOS `/tmp` → `/private/tmp`처럼 `referenceDir` 자체가 심볼릭 링크일 때, 에이전트가 어느 형태의 절대경로를 써도 열려야 한다 → Task 1 테스트.
- 속성 접근(`e.topic`, `store.finish`, `view.referenceDir`)이 링크가 되면 죽은 링크 투성이 → Task 2 테스트.
- 발언 뒤 파일이 줄어 인용 라인이 파일 끝을 넘으면 오류가 아니라 끝 쪽을 보여줘야 한다 → Task 1 테스트.
- CRLF 파일은 줄 끝 `\r` 없이 나와야 한다 → Task 1 테스트.
- 공백·한글이 든 경로의 VS Code URL은 인코딩돼야 열린다 → Task 3 테스트.

---

### Task 1: 서버 — 근거 파일 조각 API

**Files:**
- Create: `server/evidence.ts`
- Modify: `server/types.ts`(타입 추가), `server/http.ts`(라우트, `/api/sessions/:id/conclude` 다음), `web/api.ts`(fetch 함수)
- Test: `test/server/evidence.test.ts`(신규), `test/server/http.test.ts`(라우트 케이스 추가)

**Interfaces:**
- Produces (`server/types.ts`):
  ```ts
  export interface EvidenceSnippet { absPath: string; relPath: string; totalLines: number; from: number; lines: string[]; start?: number; end?: number }
  ```
  `from` = `lines[0]`의 1부터 센 줄 번호. `start`/`end` = 실제 강조 범위(잘린 뒤 값).
- Produces (`server/evidence.ts`):
  ```ts
  export class EvidenceError extends Error { constructor(readonly status: 400 | 403 | 404 | 413 | 415, message: string) }
  export async function readEvidence(referenceDir: string, q: { path: string; start?: number; end?: number }): Promise<EvidenceSnippet>
  export function parseEvidenceQuery(query: unknown): { path: string; start?: number; end?: number } // 실패 시 EvidenceError(400)
  ```
- Produces (`web/api.ts`): `export const fetchEvidence = (sessionId: string, ref: { path: string; start?: number; end?: number }) => Promise<EvidenceSnippet>` (기존 `json<T>` 사용, 실패 시 서버 `error` 메시지로 throw).

- [ ] **Step 1: 실패하는 테스트 작성** — `test/server/evidence.test.ts`. `mkdtemp(join(tmpdir(), ...))`로 폴더를 만들고 그 안에 `ref/`(참고 폴더)와 `outside/`를 둔다. 케이스와 기대값:
  - `a.ts`(30줄, `L1`..`L30`), `{path:"a.ts", start:25, end:26}` → `start 25, end 26, from 5, lines.length 26(5~30), totalLines 30, relPath "a.ts"`, `absPath === await realpath(ref/a.ts)`
  - `{path:"a.ts"}`(라인 없음) 300줄 파일 → `from 1, lines.length 200, start undefined`
  - 절대경로 `join(ref,"a.ts")`로도 같은 결과
  - **심볼릭 링크 루트**: `symlink(ref, link)` 후 `readEvidence(link, {path: join(ref,"a.ts")})`와 `readEvidence(ref, {path: join(link,"a.ts")})` 둘 다 성공
  - 범위 밖: `{start:40}`(30줄) → `start 30, end 30`, 오류 아님. `{start:1, end:500}` → `end 200`
  - CRLF: `"x\r\ny\r\n"` → `lines ["x","y"], totalLines 2`. 빈 파일 → `totalLines 0, lines []`
  - 거부(status): `"../outside/s.txt"` → 403, 절대경로 `outside/s.txt` → 403, `ref/esc`가 `outside/s.txt`를 가리키는 심볼릭 링크 → 403, `"없음.ts"` → 404, `"sub"`(디렉터리) → 400, 1 MiB + 1 B 파일 → 413, 앞쪽에 `\0` 있는 파일 → 415
  - `parseEvidenceQuery`: `{path:""}`·`{}` → 400, `{path:"a",start:"0"}`·`"x"`·`"1.5"` → 400, `{path:"a",end:"3"}`(start 없음) → 400, `{path:"a",start:"5",end:"3"}` → 400, `{path:"a",start:"2",end:"4"}` → `{path:"a",start:2,end:4}`, `path`에 `\0` → 400

- [ ] **Step 2: 실패 확인** — `npx vitest run test/server/evidence.test.ts` → 모듈 없음으로 FAIL.

- [ ] **Step 3: `server/evidence.ts` 구현**
  - 오류 메시지(고정): 400 `"경로가 필요합니다"`·`"잘못된 라인 범위"`·`"일반 파일이 아닙니다"`, 403 `"참고 폴더 밖 경로입니다"`, 404 `"파일 없음"`, 413 `"파일이 너무 큽니다 (1 MiB 초과)"`, 415 `"바이너리 파일은 볼 수 없습니다"`.
  - 순서: `root = realpath(referenceDir)` → 후보 `cand = resolve(referenceDir, path)` → **어휘 검사**: `cand`가 `resolve(referenceDir)` 또는 `root` 둘 중 하나 안이어야 함(아니면 stat 전에 403, 밖 파일 존재 여부를 흘리지 않음) → `realpath(cand)`(ENOENT → 404) → realpath가 `root` 안이어야 함(아니면 403) → `stat`: 일반 파일 아님 400, 크기 초과 413 → 읽고 NUL 검사 → `/\r?\n/`로 나누고 마지막 빈 조각 제거.
  - "안" 판정은 `const r = relative(base, p); r !== "" && !r.startsWith("..") && !isAbsolute(r)` (문자열 접두사 비교 금지).
  - 창 계산: `s = min(start, total)`, `e = min(end ?? start, s + 199, total)`, `from = max(1, s - 20)`, `to = min(total, e + 20)`. 라인 없으면 `from 1, to min(total, 200)`. `total 0`이면 `start/end` 생략.

- [ ] **Step 4: 라우트 테스트 추가** — `test/server/http.test.ts`에 `describe("GET /api/sessions/:id/file")`. 세션은 `m.store.create({...meta, referenceDir})`로 직접 만든다.
  - 없는 세션 → 404 `"세션 없음"`, `referenceDir` 없는 세션 → 404 `"참고 폴더가 없는 세션입니다"`
  - `?path=a.ts&start=2` → 200, `json().start === 2`
  - `?path=../x` → 403, `?path=a.ts&start=0` → 400 (각 `json().error` 존재)

- [ ] **Step 5: 라우트·타입·`fetchEvidence` 구현** — `app.get<{ Params: { id: string }; Querystring: Record<string, string> }>("/api/sessions/:id/file", ...)`: `store.get` → `parseEvidenceQuery(req.query)` → `readEvidence(rec.meta.referenceDir, q)`; `EvidenceError`면 `reply.code(e.status).send({ error: e.message })`. `fetchEvidence`는 `URLSearchParams`로 쿼리를 만든다.

- [ ] **Step 6: 통과 확인** — `npm run typecheck && npx vitest run test/server` → PASS.

- [ ] **Step 7: 커밋**
  ```bash
  git add server/evidence.ts server/types.ts server/http.ts web/api.ts test/server/evidence.test.ts test/server/http.test.ts
  git commit -m "[feat] 근거 파일 조각 API: 참고 폴더 안 경로만 realpath 검증"
  ```

### Task 2: 클라이언트 경로 판별 + 프롬프트 형식 지시

**Files:**
- Create: `web/evidenceRef.ts`
- Modify: `server/orchestrator/prompts.ts:41`
- Test: `test/web/evidenceRef.test.ts`(신규), `test/orchestrator/prompts.test.ts`

**Interfaces:**
- Produces: `export interface EvidenceRef { path: string; start?: number; end?: number }`, `export function parseEvidenceRef(code: string): EvidenceRef | null`

- [ ] **Step 1: 실패하는 테스트** — `it.each` 표:
  - 링크: `server/agents/codexCli.ts:23-24` → `{path:"server/agents/codexCli.ts",start:23,end:24}`, `CHANGELOG.md:8` → `{path:"CHANGELOG.md",start:8}`, `package.json` → `{path:"package.json"}`, `/Users/x/한글 폴더/a.ts:3`은 공백 때문에 null이지만 `/Users/x/한글/a.ts:3` → `{path:"/Users/x/한글/a.ts",start:3}`, `.env` → `{path:".env"}`, `docs/README` → `{path:"docs/README"}`(슬래시 있으면 확장자 불필요), `ChatLog.tsx` → `{path:"ChatLog.tsx"}`
  - null: `0.169`, `MAX_TOPIC_LENGTH`, `foo()`, `npm run typecheck`, `https://a.com/x.ts`, `e.topic`, `store.finish`, `view.referenceDir`, `web/components/`(끝 슬래시), `a.ts:0`, `a.ts:5-3`, `a.ts:23:5`, `text_delta{text:""}`, `--disable`, 빈 문자열, `@types/node`는 링크(`{path:"@types/node"}`, 허용하는 오탐으로 고정)
- prompts 테스트: 참고 폴더 있는 시스템 프롬프트가 `` `상대경로:라인` ``과 `` `상대경로:시작-끝` ``을 포함.

- [ ] **Step 2: 실패 확인** — `npx vitest run test/web/evidenceRef.test.ts test/orchestrator/prompts.test.ts` → FAIL.

- [ ] **Step 3: 구현**
  - 형식: `^(경로)(?::(\d+)(?:-(\d+))?)?$`, 경로 문자 `[\p{L}\p{N}_.@+~/-]`(`u` 플래그), `://` 포함 금지, 끝 `/` 금지. 줄 번호는 1 이상, `end >= start`.
  - 경로에 `/`가 있으면 그대로 링크. 없으면 확장자(마지막 `.` 뒤, 소문자 비교)가 허용 목록에 있어야 함: `ts tsx js jsx mjs cjs json md mdx css scss html py java kt go rs rb sh yml yaml toml xml sql txt env lock gradle properties c h cpp swift vue svelte`. `.env`처럼 `.`으로 시작하는 파일도 같은 규칙.
  - 프롬프트: `"- 참고 폴더 ${referenceDir} 의 파일은 근거로 읽어도 된다(읽기 전용). 근거 파일은 \`상대경로:라인\` 또는 \`상대경로:시작-끝\` 형식으로 백틱 안에 적어라."`

- [ ] **Step 4: 통과 확인** — 같은 명령 → PASS.

- [ ] **Step 5: 커밋**
  ```bash
  git add web/evidenceRef.ts server/orchestrator/prompts.ts test/web/evidenceRef.test.ts test/orchestrator/prompts.test.ts
  git commit -m "[feat] 인라인 코드 근거 경로 판별, 근거 표기 형식 지시"
  ```

### Task 3: UI — 링크 표시와 근거 패널

**Files:**
- Create: `web/components/Evidence.tsx`(context·provider·패널·조각 표시)
- Modify: `web/components/SafeMarkdown.tsx`(`code` 컴포넌트), `web/App.tsx:126-127`(ChatLog·ResultCard를 provider로 감쌈), `web/styles.css`
- Test: `test/web/evidence.test.ts`(신규)

**Interfaces:**
- Consumes: `parseEvidenceRef`, `EvidenceRef`(Task 2), `fetchEvidence`, `EvidenceSnippet`(Task 1)
- Produces (`web/components/Evidence.tsx`):
  ```ts
  export const EvidenceContext: React.Context<((ref: EvidenceRef) => void) | null> // 기본 null = 링크 없음
  export function EvidenceProvider(p: { sessionId: string | null; enabled: boolean; children: ReactNode }): JSX.Element
  export function EvidenceView(p: { snippet: EvidenceSnippet }): JSX.Element // 순수 표시, 테스트 대상
  export function vscodeUrl(absPath: string, line?: number): string // `vscode://file${encodeURI(absPath)}:${line ?? 1}`
  ```

- [ ] **Step 1: 실패하는 테스트** (`renderToStaticMarkup`)
  - provider 없이 `SafeMarkdown`에 `` 근거 `a.ts:3` `` → `<button`·`evidence-link` 없음
  - `EvidenceContext.Provider value={() => {}}` 안에서 같은 입력 → `<button type="button" class="evidence-link"`, 안에 `<code>a.ts:3</code>`
  - 같은 provider 안이라도 코드 블록 ```` ```\na.ts:3\n``` ```` 과 `` `e.topic` `` → 버튼 없음
  - `EvidenceProvider enabled={false}` 안 → 버튼 없음
  - `EvidenceView`: `from 9, lines ["a","<script>x</script>","![i](http://evil.example/x)"], start 10, end 10` → `10`번 줄만 `class="hl"`, `&lt;script&gt;` 포함, `<img`·`<script` 없음
  - `vscodeUrl("/Users/x/한글 폴더/a.ts", 12)` → `"vscode://file/Users/x/%ED%95%9C%EA%B8%80%20%ED%8F%B4%EB%8D%94/a.ts:12"`

- [ ] **Step 2: 실패 확인** — `npx vitest run test/web/evidence.test.ts` → FAIL.

- [ ] **Step 3: 구현**
  - `SafeMarkdown` `code`: 인라인 판정 = `className`에 `language-` 없음 AND 텍스트에 `\n` 없음(react-markdown 블록 코드는 끝 개행을 가짐). context가 있고 `parseEvidenceRef`가 값을 주면 `<button type="button" className="evidence-link" onClick={() => open(ref)}><code>{text}</code></button>`, 아니면 기본 `<code>`.
  - `EvidenceProvider`: `enabled && sessionId`일 때만 context 값 제공. 상태 `target`, 조각/오류/로딩을 들고 `<dialog className="evidence">`를 `showModal()`. 열 때마다 `fetchEvidence`(이전 요청 결과가 늦게 와도 덮어쓰지 않게 요청 순번 비교). 닫기 = 버튼·Esc·백드롭.
  - 패널 구성(문구 고정): 제목 `relPath:start-end`(라인 없으면 경로만), 안내 `"현재 파일 기준 · 발언 이후 바뀌었을 수 있음"`, 버튼 `"VS Code에서 열기"`(`<a href={vscodeUrl(absPath, start)}>`), `"경로 복사"`(`relPath[:start[-end]]` 클립보드), `"닫기"`. 로딩 `"불러오는 중…"`, 오류는 서버 메시지 그대로.
  - `EvidenceView`: `<pre className="evidence-code">` 안에 줄마다 `<span className={hl ? "hl" : undefined}><span className="ln">{n}</span>{text}\n</span>`. 강조 첫 줄로 `scrollIntoView({ block: "center" })`(effect, 패널 쪽).
  - App: `<EvidenceProvider key={selected} sessionId={selected} enabled={!!view.referenceDir}>`로 ChatLog·ResultCard를 감싼다(세션 바뀌면 패널 초기화).
  - CSS: `dialog.evidence { margin: 0 0 0 auto; width: min(60vw, 760px); background: #fff; color: #1d2130; }`, `@media (max-width: 759px) { dialog.evidence { width: 100vw; } }`, `.evidence-code .hl { background: #fff3c4; }`, `.ln`은 고정폭·흐린 색·`user-select: none`, `.evidence-link`는 버튼 기본 스타일 제거 + 밑줄 점선 + `cursor: pointer`.

- [ ] **Step 4: 통과 확인** — `npm run typecheck && npm test` → PASS.

- [ ] **Step 5: 화면 확인** — scratchpad `.mts` 스크립트로 임시 데이터 폴더 + FakeAgent 서버를 띄운다(4317 피함, 빌드한 `web` 제공). FakeAgent 발언에 `` `server/http.ts:20` ``와 `` `e.topic` ``을 넣고 참고 폴더 = 이 저장소로 세션 생성. Edge를 `--headless=new --remote-debugging-port=<포트>`로 띄우고 CDP(`Runtime.evaluate`로 `.evidence-link` 클릭 → `Page.captureScreenshot`)로 데스크톱 1280px·모바일 390px 패널을 캡처. 확인: 링크는 `server/http.ts:20`만, 패널에 20번 줄 강조. 결과 `screenshots/evidence-desktop.png`·`evidence-mobile.png`.

- [ ] **Step 6: 커밋**
  ```bash
  git add web/components/Evidence.tsx web/components/SafeMarkdown.tsx web/App.tsx web/styles.css test/web/evidence.test.ts screenshots/evidence-desktop.png screenshots/evidence-mobile.png
  git commit -m "[feat] 근거 링크 클릭 시 코드 조각 패널과 VS Code 열기"
  ```

### Task 4: 문서·기록

**Files:**
- Modify: `CLAUDE.md`(Gotchas), `CHANGELOG.md`(2026-12-21 섹션), `docs/development-roadmap.md:18`

- [ ] **Step 1: CLAUDE.md Gotcha 추가** — 2줄: ① 근거 API는 어휘 검사(stat 전 403) → realpath 검사 순서이고 기준은 `referenceDir`·그 realpath 둘 다(macOS `/tmp`↔`/private/tmp`), "안" 판정은 `relative` 기반(접두사 비교 금지). ② 인라인 코드 판정은 `language-` 없음 + 개행 없음(react-markdown 블록 코드는 끝 개행), 슬래시 없는 경로는 확장자 허용 목록(`web/evidenceRef.ts`)으로 속성 접근 오탐을 막는다.
- [ ] **Step 2: CHANGELOG** — `### 기능 추가`에 "파일:라인 근거 링크" 항목(증상: 근거 확인에 에디터 왕복 → 해결: A안 요약), `### 관련 커밋`에 Task 1~3 커밋.
- [ ] **Step 3: 로드맵** — `development-roadmap.md` P1 진행 줄에 "② 근거 링크 완료(`feat/p1-evidence-links`, 설계 `superpowers/specs/2026-12-21-evidence-links-design.md`)".
- [ ] **Step 4: 최종 검증** — `npm run typecheck && npm test` → 전부 PASS.
- [ ] **Step 5: 커밋**
  ```bash
  git add CLAUDE.md CHANGELOG.md docs/development-roadmap.md docs/superpowers/specs/2026-12-21-evidence-links-design.md docs/superpowers/plans/2026-12-21-evidence-links.md
  git commit -m "[docs] 근거 링크 설계·계획·기록"
  ```
