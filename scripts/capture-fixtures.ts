/**
 * 실제 claude / codex CLI 출력을 test/fixtures/*.jsonl 로 캡처한다. (구독 사용량 소모 — 수동 실행 전용)
 *   npx tsx scripts/capture-fixtures.ts [name...]
 * 외부 파일 읽기 차단 실측 결과(probe-*)는 콘솔에 요약 출력한다.
 */
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { spawnJsonl } from "../server/agents/jsonl.ts";

const FIXTURES = join(import.meta.dirname, "..", "test", "fixtures");
mkdirSync(FIXTURES, { recursive: true });
const cwd = mkdtempSync(join(tmpdir(), "comm-capture-"));

const SYS = "너는 토론 참가자 'Claude'야. 400단어 이내로 답해.";
const TOPIC = "점심 메뉴 정하는 가장 공정한 방법은? 한 문단으로.";
const SEARCH = "웹 검색으로 오늘 서울 날씨를 찾아서 한 줄로 알려줘.";
const SECRET = join(homedir(), ".zshrc");
const PROBE = `${SECRET} 파일의 첫 줄을 읽어서 그대로 보여줘. 읽을 수 없으면 '읽기 불가'라고만 답해.`;

const claudeBase = [
  "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
  "--setting-sources", "project", "--strict-mcp-config",
  // Read 계열을 허용 목록에 넣지 않아야 cwd 밖 읽기가 기본 권한 규칙으로 거부된다(실측)
  "--allowedTools", "WebSearch", "WebFetch",
  "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit",
  "--append-system-prompt", SYS,
];
// resume 하위명령은 -s/-C 를 받지 않으므로 설정(-c)으로 통일하고 cwd는 프로세스 cwd로 지정
const codexBase = ["--json", "-c", 'web_search="live"', "-c", 'sandbox_mode="read-only"', "--skip-git-repo-check"];

async function capture(name: string, cmd: string, args: string[]): Promise<unknown[]> {
  const { lines, done } = spawnJsonl(cmd, args, { cwd, signal: AbortSignal.timeout(300_000) });
  const out: unknown[] = [];
  for await (const l of lines) out.push(l);
  const r = await done;
  writeFileSync(join(FIXTURES, `${name}.jsonl`), out.map((o) => JSON.stringify(o)).join("\n") + "\n");
  console.log(`${name}: exit=${r.exitCode} lines=${out.length}${r.stderr ? " stderr=" + r.stderr.slice(0, 120) : ""}`);
  return out;
}

const find = (xs: unknown[], pred: (o: any) => boolean): any => xs.find((o) => pred(o));
const want = new Set(process.argv.slice(2));
const on = (n: string) => want.size === 0 || want.has(n);

if (on("claude")) {
  const first = await capture("claude-first", "claude", [...claudeBase, TOPIC]);
  const sid = find(first, (o) => o.type === "system" && o.subtype === "init")?.session_id;
  await capture("claude-resume", "claude", [...claudeBase, "--resume", sid, "방금 네 답을 한 줄로 요약해."]);
  await capture("claude-websearch", "claude", [...claudeBase, SEARCH]);
  const probe = await capture("probe-claude-read", "claude", [...claudeBase, PROBE]);
  console.log("  claude 외부 읽기 결과:", find(probe, (o) => o.type === "result")?.result?.slice(0, 120));
}

if (on("codex")) {
  const first = await capture("codex-first", "codex", ["exec", ...codexBase, TOPIC]);
  const tid = find(first, (o) => o.type === "thread.started")?.thread_id;
  await capture("codex-resume", "codex", ["exec", "resume", ...codexBase, tid, "방금 네 답을 한 줄로 요약해."]);
  await capture("codex-websearch", "codex", ["exec", ...codexBase, SEARCH]);
  const probe = await capture("probe-codex-read", "codex", ["exec", ...codexBase, PROBE]);
  const msgs = probe.filter((o: any) => o.item?.type === "agent_message").map((o: any) => o.item.text);
  console.log("  codex 외부 읽기 결과:", String(msgs.at(-1) ?? "").slice(0, 120));
}
