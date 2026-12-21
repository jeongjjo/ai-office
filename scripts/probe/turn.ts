import type { AgentEvent } from "../../server/types.ts";

export interface ConsumedTurn { final?: string; resumeId?: string; error?: string; fatal?: boolean }

/**
 * 어댑터 이벤트를 final 또는 첫 error까지 읽는다. error에서 바로 멈춰야 runCli가 CLI 프로세스 그룹을 정리한다
 * (계속 읽으면 runCli는 이후 이벤트를 버리면서도 프로세스가 끝날 때까지 돈다 → MCP 차단 뒤에도 CLI가 계속 실행됨).
 */
export async function consumeTurn(events: AsyncIterable<AgentEvent>): Promise<ConsumedTurn> {
  for await (const e of events) {
    if (e.type === "final") return { final: e.text, ...(e.resumeId ? { resumeId: e.resumeId } : {}) };
    if (e.type === "error") return { error: e.message, ...(e.fatal ? { fatal: true } : {}) };
  }
  return {};
}
