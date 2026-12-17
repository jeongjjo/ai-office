import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentEvent } from "../../server/types.ts";

export function loadFixture(name: string): any[] {
  const p = fileURLToPath(new URL(`../fixtures/${name}.jsonl`, import.meta.url));
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export function replay(lines: unknown[], map: (l: unknown) => AgentEvent[]): AgentEvent[] {
  return lines.flatMap((l) => map(l));
}
