/**
 * CLI ↔ ai-office 토론 연동 (/comm 스킬이 부른다). 서버 코드는 바꾸지 않고 기존 API만 쓴다.
 *   npx tsx scripts/comm-discuss.ts preview <draft.md>          설정 전체·해시 출력, 새 승인 ID 발급
 *   npx tsx scripts/comm-discuss.ts start <draft.md> <approvalId> 해시 대조 → 승인 ID 소비 → POST 1회
 *   npx tsx scripts/comm-discuss.ts wait <sessionId> [초]       확정된 결론 회수 (기본 1800초, 넘으면 다시 wait)
 *   npx tsx scripts/comm-discuss.ts list                         최근 세션 (응답 유실 시 후보 확인용)
 *   npx tsx scripts/comm-discuss.ts save <name.md> < 본문        docs/discussions/에 새 파일로만 저장
 * 설계: docs/discussions/2026-12-24-cli-comm-integration.md "첫 단계 구현 범위".
 * 초안 = JSON 앞머리(--- 줄 사이) + 본문(주제). 앞머리 허용 필드: participants·rounds·untilConsensus·unlimited·independentFirst·referenceDir.
 * 서버는 COMM_PORT(기본 4317)의 127.0.0.1만, 리디렉션 금지. 자동 재시도 없음: 응답이 유실되면 list로 후보를 보고 사용자가 고른다.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, writeSync, constants } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_TOPIC_LENGTH = 4000; // server/http.ts와 같은 값 (Claude --append-system-prompt 인자 한도)
const FIELDS = new Set(["participants", "rounds", "untilConsensus", "unlimited", "independentFirst", "referenceDir"]);
const ROLES = new Set(["proposer", "critic", "free"]);

export type Body = {
  topic: string; participants: { agentId: string; role: string }[];
  rounds?: number; untilConsensus?: boolean; unlimited?: boolean; independentFirst?: boolean; referenceDir?: string;
};
export type Deps = { dataDir: string; docsDir: string; port: number; fetch: typeof fetch; log: (s: string) => void };

export class CommError extends Error {}

/** 초안을 POST 본문으로 바꾼다. 허용 밖 필드·라운드마다 확인·실행 모드는 거부(실행 모드도 같은 POST로 시작된다) */
export function parseDraft(text: string): Body {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) throw new CommError("초안 형식: 첫 줄 ---, JSON 설정, ---, 그 아래 주제");
  let head: Record<string, unknown>;
  try { head = JSON.parse(m[1]!); } catch (e) { throw new CommError(`앞머리 JSON 오류: ${(e as Error).message}`); }
  if (!head || typeof head !== "object" || Array.isArray(head)) throw new CommError("앞머리는 JSON 객체여야 한다");
  const extra = Object.keys(head).filter((k) => !FIELDS.has(k));
  if (extra.length) throw new CommError(`허용하지 않는 필드: ${extra.join(", ")} (라운드마다 확인·실행 모드는 화면에서)`);
  const topic = m[2]!.trim();
  if (!topic) throw new CommError("주제가 비었다");
  if (topic.length > MAX_TOPIC_LENGTH) throw new CommError(`주제 ${topic.length}자: ${MAX_TOPIC_LENGTH}자 이내로 (긴 자료는 참고 폴더 + 필독 경로)`);
  const ps = head.participants;
  if (!Array.isArray(ps) || ps.some((p) => !p || typeof p.agentId !== "string" || !ROLES.has(p.role) || Object.keys(p).length !== 2)) {
    throw new CommError("participants: [{agentId, role(proposer|critic|free)}]");
  }
  for (const k of ["untilConsensus", "unlimited", "independentFirst"] as const) {
    if (head[k] !== undefined && typeof head[k] !== "boolean") throw new CommError(`${k}는 true/false`);
  }
  if (head.rounds !== undefined && !Number.isInteger(head.rounds)) throw new CommError("rounds는 정수");
  if (head.referenceDir !== undefined && (typeof head.referenceDir !== "string" || !isAbsolute(head.referenceDir))) throw new CommError("referenceDir는 절대경로");
  return { topic, ...(head as Omit<Body, "topic">), participants: ps.map((p) => ({ agentId: p.agentId, role: p.role })) };
}

/** 해시 = POST 본문 + 참고 폴더 실경로. 승인 뒤 초안이나 링크 대상이 바뀌면 달라진다 */
export function draftHash(body: Body): { hash: string; referenceReal: string | null } {
  let referenceReal: string | null = null;
  if (body.referenceDir) {
    try { referenceReal = realpathSync(body.referenceDir); } catch { throw new CommError(`참고 폴더가 없다: ${body.referenceDir}`); }
  }
  const hash = createHash("sha256").update(JSON.stringify({ body, referenceReal })).digest("hex");
  return { hash, referenceReal };
}

const dir = (d: Deps, name: string) => { const p = join(d.dataDir, "comm", name); mkdirSync(p, { recursive: true }); return p; };
const base = (d: Deps) => `http://127.0.0.1:${d.port}`;

async function api(d: Deps, path: string, init?: RequestInit) {
  const res = await d.fetch(base(d) + path, { ...init, redirect: "error" });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/** 미리보기: 사용자가 승인할 전체 내용을 보여 주고 매번 새 승인 ID를 만든다 */
export function preview(d: Deps, draftPath: string) {
  const body = parseDraft(readFileSync(draftPath, "utf8"));
  const { hash, referenceReal } = draftHash(body);
  const approvalId = randomUUID();
  writeFileSync(join(dir(d, "approvals"), `${approvalId}.json`), JSON.stringify({ approvalId, hash, draft: resolve(draftPath), createdAt: new Date().toISOString() }), { flag: "wx" });
  const mode = body.unlimited ? "무제한(합의 또는 결론 요청까지)" : body.untilConsensus ? "합의 모드(상한 10)" : `${body.rounds ?? "?"}라운드`;
  d.log([
    "── 토론 미리보기 ──",
    `참가자: ${body.participants.map((p) => `${p.agentId}(${p.role})`).join(", ")}`,
    `라운드: ${mode}${body.independentFirst ? ", 1라운드 독립 답변" : ""}`,
    `참고 폴더: ${referenceReal ?? "없음"}${referenceReal && referenceReal !== body.referenceDir ? ` (입력 ${body.referenceDir})` : ""}`,
    `주제 (${body.topic.length}자):`, body.topic, "",
    `해시: ${hash}`, `승인 ID: ${approvalId}`,
  ].join("\n"));
  return { approvalId, hash, body };
}

/** 시작: 해시 대조 → 승인 ID 배타 소비(rename) → POST 1회. 실패해도 재전송하지 않는다 */
export async function start(d: Deps, draftPath: string, approvalId: string) {
  if (!/^[0-9a-f-]{36}$/.test(approvalId)) throw new CommError("승인 ID 형식이 아니다");
  const approvals = dir(d, "approvals");
  const file = join(approvals, `${approvalId}.json`);
  if (!existsSync(file)) throw new CommError("없거나 이미 쓴 승인 ID: preview로 다시 승인받을 것");
  const approval = JSON.parse(readFileSync(file, "utf8")) as { hash: string };
  const body = parseDraft(readFileSync(draftPath, "utf8"));
  if (draftHash(body).hash !== approval.hash) throw new CommError("승인 뒤 초안이나 참고 폴더 실경로가 바뀌었다: preview로 다시 승인받을 것");
  try {
    renameSync(file, join(approvals, `${approvalId}.used`)); // 같은 승인으로 동시에 시작해도 하나만 성공한다
  } catch {
    throw new CommError("이미 쓴 승인 ID: preview로 다시 승인받을 것");
  }
  const record = (extra: object) => writeFileSync(join(dir(d, "starts"), `${approvalId}.json`), JSON.stringify({ approvalId, hash: approval.hash, at: new Date().toISOString(), ...extra }));
  let res: Awaited<ReturnType<typeof api>>;
  try {
    res = await api(d, "/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    record({ lost: true });
    throw new CommError(`응답을 받지 못했다(${(e as Error).message}). 다시 보내지 않는다: list로 시작됐는지 확인할 것`);
  }
  const id = res.status === 200 && typeof res.json?.id === "string" ? (res.json.id as string) : null;
  if (!id) {
    record({ status: res.status });
    throw new CommError(`시작 실패 ${res.status}: ${res.json?.error ?? "응답 형식 오류"}${res.status === 409 ? " (진행 중인 세션이 있다)" : ""}`);
  }
  record({ sessionId: id });
  d.log(`시작: ${id}  (진행은 화면의 이 세션에서 볼 수 있다)`);
  return id;
}

type Rec = { meta: { status: string; topic: string }; events: { type: string; status?: string; result?: string }[] };

/** 확정된 결론만 성공: 상태 done + 마지막 session_end에 result. 후속 질문이 실패하면 옛 결론을 내지 않는다 */
export function settled(rec: Rec): { done: false; ended: boolean } | { done: true; result: string } {
  const last = [...rec.events].reverse().find((e) => e.type === "session_end");
  if (rec.meta.status === "running") return { done: false, ended: false };
  if (rec.meta.status === "done" && last?.status === "done" && last.result) return { done: true, result: last.result };
  return { done: false, ended: true };
}

export async function wait(d: Deps, id: string, timeoutSec = 1800, pollMs = 3000) {
  if (!/^[\w-]{1,40}$/.test(id)) throw new CommError("세션 ID 형식이 아니다");
  const until = Date.now() + timeoutSec * 1000;
  for (;;) {
    const res = await api(d, `/api/sessions/${id}`);
    if (res.status === 404) throw new CommError("세션이 없다");
    if (res.status !== 200) throw new CommError(`조회 실패 ${res.status}`);
    const rec = res.json as Rec;
    const s = settled(rec);
    if (s.done) { d.log(s.result); return s.result; }
    if (s.ended) throw new CommError(`결론 없이 끝났다: 상태 ${rec.meta.status} (화면에서 확인·재시도)`);
    if (Date.now() >= until) throw new CommError(`아직 진행 중이다. 조회만 다시: wait ${id}`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export async function list(d: Deps, n = 10) {
  const res = await api(d, "/api/sessions");
  if (res.status !== 200 || !Array.isArray(res.json)) throw new CommError(`목록 조회 실패 ${res.status}`);
  const rows = (res.json as { id: string; topic: string; status: string; createdAt: string }[])
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, n)
    .map((m) => `${m.id}  ${m.status.padEnd(17)} ${m.createdAt}  ${m.topic.split("\n")[0]!.slice(0, 60)}`);
  d.log(rows.join("\n"));
  return rows;
}

/** 채택한 결론 문서 저장: docs/discussions 실경로 안에 새 파일만 (덮어쓰기·링크 거부) */
export function save(d: Deps, name: string, content: string) {
  if (!/^[\w.-]+\.md$/.test(name) || name.startsWith(".")) throw new CommError("파일 이름: 영문·숫자·.-_ + .md");
  const real = realpathSync(d.docsDir);
  if (real !== resolve(d.docsDir)) throw new CommError("docs/discussions가 링크다: 저장 거부");
  let fd: number;
  try {
    fd = openSync(join(real, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch (e) {
    throw new CommError(`이미 있거나 만들 수 없다: ${name} (${(e as NodeJS.ErrnoException).code})`);
  }
  try { writeSync(fd, content); } finally { closeSync(fd); }
  d.log(`저장: docs/discussions/${name}`);
}

async function main() {
  const REPO = join(import.meta.dirname, "..");
  const d: Deps = { dataDir: join(REPO, "data"), docsDir: join(REPO, "docs", "discussions"), port: Number(process.env.COMM_PORT ?? 4317), fetch, log: (s) => console.log(s) };
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "preview" && a) preview(d, a);
  else if (cmd === "start" && a && b) await start(d, a, b);
  else if (cmd === "wait" && a) await wait(d, a, b ? Number(b) : undefined);
  else if (cmd === "list") await list(d);
  else if (cmd === "save" && a) save(d, a, readFileSync(0, "utf8"));
  else throw new CommError("사용법: preview <draft> | start <draft> <approvalId> | wait <id> [초] | list | save <name.md> < 본문");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => { console.error(e instanceof CommError ? `오류: ${e.message}` : e); process.exit(1); });
}
