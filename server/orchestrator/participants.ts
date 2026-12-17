import { nanoid } from "nanoid";
import type { AgentConfig, CreateSessionInput, Participant } from "../types.ts";

export const MIN_PARTICIPANTS = 2;
export const MAX_PARTICIPANTS = 4;

export function assignSlots(input: CreateSessionInput["participants"], cfgs: AgentConfig[]): Participant[] {
  if (input.length < MIN_PARTICIPANTS || input.length > MAX_PARTICIPANTS) {
    throw new Error(`참가자는 ${MIN_PARTICIPANTS}~${MAX_PARTICIPANTS}명이어야 합니다`);
  }
  const byId = new Map(cfgs.map((c) => [c.id, c]));
  const totals = new Map<string, number>();
  for (const p of input) {
    if (!byId.has(p.agentId)) throw new Error(`등록되지 않은 에이전트: ${p.agentId}`);
    totals.set(p.agentId, (totals.get(p.agentId) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return input.map((p) => {
    const n = (seen.get(p.agentId) ?? 0) + 1;
    seen.set(p.agentId, n);
    const name = byId.get(p.agentId)!.displayName;
    return { slotId: nanoid(8), agentId: p.agentId, role: p.role, label: totals.get(p.agentId)! > 1 ? `${name} #${n}` : name };
  });
}

export function pickSummarizer(ps: Participant[]): Participant {
  return ps.find((p) => p.role === "proposer") ?? ps[0];
}
