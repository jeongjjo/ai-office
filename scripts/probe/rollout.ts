import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Codex 세션 기록 파일: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<시각>-<threadId>.jsonl */
export function codexRolloutLines(threadId: string): { lines: unknown[]; bad: number } {
  const dir = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  if (!existsSync(dir)) return { lines: [], bad: 0 };
  const file = (readdirSync(dir, { recursive: true }) as string[]).find((n) => n.endsWith(`-${threadId}.jsonl`));
  if (!file) return { lines: [], bad: 0 };
  let bad = 0;
  const lines = readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { bad++; return []; }
  });
  // 파싱 실패 줄 수를 같이 돌려준다: 버린 줄에 도구 기록이 있었을 수 있다 → 도구 판정은 검증 불가
  return { lines, bad };
}
