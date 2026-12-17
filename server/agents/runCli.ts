import { spawnJsonl } from "./jsonl.ts";
import type { AgentEvent } from "../types.ts";

/** CLI를 실행해 매핑된 AgentEvent를 흘린다. final/error 없이 끝나면 error를 만든다. */
export async function* runCli(
  cmd: string,
  args: string[],
  opts: { cwd: string; signal: AbortSignal; stdin?: string },
  map: (line: unknown) => AgentEvent[],
): AsyncIterable<AgentEvent> {
  const { lines, done } = spawnJsonl(cmd, args, opts);
  let terminal = false;
  for await (const line of lines) {
    for (const ev of map(line)) {
      if (terminal) continue;
      if (ev.type === "final" || ev.type === "error") terminal = true;
      yield ev;
    }
  }
  const r = await done;
  if (terminal) return;
  if (r.aborted) yield { type: "error", message: "중단됨" };
  else yield { type: "error", message: `${cmd} 종료 코드 ${r.exitCode}: ${r.stderr.slice(0, 500) || "응답 없음"}` };
}
