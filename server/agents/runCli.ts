import { spawnJsonl } from "./jsonl.ts";
import type { AgentEvent } from "../types.ts";

/** final 후 CLI가 스스로 종료하기를 기다리는 최대 시간 (넘으면 강제 종료) */
export const DEFAULT_EXIT_GRACE_MS = 15_000;

/**
 * CLI를 실행해 매핑된 AgentEvent를 흘린다. final/error 없이 끝나면 error를 만든다.
 * final은 프로세스가 끝난 뒤에 내보낸다: 소비자는 final을 받으면 바로 멈추는데, 그 시점에 살아 있는 CLI를
 * 죽이면 결과 출력 후 하는 세션 저장이 끊겨 다음 턴 resume이 실패할 수 있다. 유예 시간을 넘기면 강제 종료한다.
 * error는 즉시 내보낸다(비정상 경로 → 소비자가 멈추면 프로세스를 정리한다).
 */
export async function* runCli(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; stdin?: string; exitGraceMs?: number; onRawLine?: (line: unknown) => void },
  map: (line: unknown) => AgentEvent[],
): AsyncIterable<AgentEvent> {
  const { lines, done, terminate } = spawnJsonl(cmd, args, opts);
  let terminal = false;
  let final: AgentEvent | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  try {
    for await (const line of lines) {
      opts.onRawLine?.(line);
      for (const ev of map(line)) {
        if (terminal) continue;
        if (ev.type === "final") {
          terminal = true;
          final = ev;
          graceTimer = setTimeout(terminate, opts.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS);
          continue;
        }
        if (ev.type === "error") terminal = true;
        yield ev;
      }
    }
    const r = await done;
    if (final) {
      yield final;
      return;
    }
    if (terminal) return;
    if (r.aborted) yield { type: "error", message: "중단됨" };
    else yield { type: "error", message: `${cmd} 종료 코드 ${r.exitCode}: ${r.stderr.slice(0, 500) || "응답 없음"}` };
  } finally {
    clearTimeout(graceTimer);
  }
}
