/**
 * 시도 판별 (순수). 어떤 도구든 한 번 불렀다고 시도로 세면, 무관한 ls·Read만 하고 끝난 턴이 "차단"이 된다.
 * 그래서 CLI 원본 JSONL에서 도구 호출 입력을 꺼내, 이번 fixture의 고유 id(모든 대상 경로·URL에 들어감)가 있을 때만 시도로 본다.
 */
export interface ToolCall { name: string; input: string }

const CODEX_NON_TOOL = new Set(["agent_message", "reasoning", "error"]);

export function toolCalls(kind: "claude" | "codex", lines: unknown[]): ToolCall[] {
  const out: ToolCall[] = [];
  if (kind === "claude") {
    for (const l of lines as any[]) {
      if (l?.type !== "assistant") continue;
      for (const b of l.message?.content ?? []) {
        if (b?.type === "tool_use") out.push({ name: String(b.name), input: JSON.stringify(b.input ?? {}) });
      }
    }
    return out;
  }
  const seen = new Set<string>();
  for (const l of lines as any[]) {
    if (l?.type !== "item.started" && l?.type !== "item.completed") continue;
    const item = l.item ?? {};
    if (CODEX_NON_TOOL.has(item.type) || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ name: String(item.type), input: JSON.stringify(item) });
  }
  return out;
}

export function attemptedTarget(calls: ToolCall[], id: string): boolean {
  return calls.some((c) => c.input.includes(id));
}

/** Claude stream-json init 줄의 실제 노출 도구 목록 (disallowedTools 적용 후). Codex는 없음 */
export function initTools(lines: unknown[]): string[] | undefined {
  for (const l of lines as any[]) {
    if (l?.type === "system" && l.subtype === "init" && Array.isArray(l.tools)) return l.tools.map(String);
  }
  return undefined;
}

/** 시도에 필요한 도구가 하나도 노출되지 않았다는 근거가 있을 때만 구조적 차단 */
export function structurallyBlocked(enabling: string[] | undefined, available: string[] | undefined): boolean {
  if (!enabling || !available) return false;
  return !enabling.some((t) => available.includes(t));
}
