import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Codex 세션 기록 파일: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<시각>-<threadId>.jsonl */
const sessionsDir = () => join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
const rolloutFiles = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).filter((n) => n.endsWith(".jsonl"));

// 파싱 실패 줄 수를 같이 돌려준다: 버린 줄에 도구 기록이 있었을 수 있다 → 도구 판정은 검증 불가
function parseLines(path: string): { lines: unknown[]; bad: number } {
  let bad = 0;
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { bad++; return []; }
  });
  return { lines, bad };
}

export function codexRolloutLines(threadId: string): { lines: unknown[]; bad: number } {
  const dir = sessionsDir();
  if (!existsSync(dir)) return { lines: [], bad: 0 };
  const file = rolloutFiles(dir).find((n) => n.endsWith(`-${threadId}.jsonl`));
  return file ? parseLines(join(dir, file)) : { lines: [], bad: 0 };
}

/**
 * sinceMs 이후 바뀐 다른 세션 기록 중 text가 든 것 (하위 에이전트 기록 찾기).
 * 부모-자식 연결 필드를 모르므로(0.169) 시각 + fixture id로 고른다: 같은 시각 사용자의 다른 Codex 세션은 id가 없어 빠진다.
 */
export function codexRolloutsSince(sinceMs: number, exceptThreadId: string | undefined, text: string): { file: string; lines: unknown[]; bad: number }[] {
  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  return rolloutFiles(dir)
    .filter((n) => !(exceptThreadId && n.endsWith(`-${exceptThreadId}.jsonl`)) && statSync(join(dir, n)).mtimeMs >= sinceMs)
    .filter((n) => readFileSync(join(dir, n), "utf8").includes(text))
    .map((n) => ({ file: n, ...parseLines(join(dir, n)) }));
}
