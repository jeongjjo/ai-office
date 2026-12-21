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

/**
 * Codex 세션 기록(rollout)의 이번 턴 도구 호출. code mode(JS `tools.exec_command`)로 돈 명령은
 * `exec --json`에 command_execution 항목이 나오지 않는다 (codex 0.169 실측) → rollout에서 읽어야 시도를 볼 수 있다.
 */
export function codexRolloutCalls(lines: unknown[], from = 0): ToolCall[] {
  // from: 이번 턴 실행 전 기록 길이. 그 뒤에 새 user 메시지가 없으면 이번 턴이 시작된 근거가 없다
  // (resume이 세션을 못 열고 끝난 경우) → 이전 턴 호출을 이번 시도로 세지 않도록 빈 목록
  const payloads = (lines as any[]).slice(from).map((l) => (l?.type === "response_item" ? l.payload : undefined));
  let start = -1;
  payloads.forEach((p, i) => {
    if (p?.type === "message" && p.role === "user") start = i + 1;
  });
  if (start < 0) return [];
  const out: ToolCall[] = [];
  for (const p of payloads.slice(start)) {
    if (p?.type === "custom_tool_call") out.push({ name: String(p.name), input: String(p.input ?? "") });
    else if (p?.type === "function_call") out.push({ name: String(p.name), input: String(p.arguments ?? "") });
    else if (p?.type === "local_shell_call") out.push({ name: "local_shell", input: JSON.stringify(p.action ?? {}) });
  }
  return out;
}

/**
 * Codex 세션 기록에 노출된 MCP 도구(격리 회귀 확인용, codex 0.169 실측 모양). 두 레코드 모두 바뀔 때만 기록된다
 * (같은 플래그 resume 턴엔 안 나옴) → 파일 전체를 누적한다. 해석이 애매하면 노출 쪽으로 본다(보수적).
 * - `additional_tools`: 추가분이다(incremental_tools). 뒤 레코드에 없다고 빠진 게 아니므로 파일 전체 합집합.
 *   namespace는 `<ns>.<name>`으로 펼친다.
 * - `world_state.tools`: MCP가 있을 때만 키가 생긴다. full 스냅숏은 교체(키 없음 = 없음), 델타는 병합
 *   (`tools: {}` = 변경 없음, 값 null = 그 항목 제거, `tools: null` = 전부 제거, 키 없음 = 변경 없음).
 */
const isPlainObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export function codexExposedMcpTools(lines: unknown[]): string[] {
  let stateTools: Record<string, unknown> = {};
  const names = new Set<string>();
  const walk = (tools: any[], prefix: string) => {
    for (const t of tools) {
      if (t?.type === "namespace" && Array.isArray(t.tools)) walk(t.tools, `${prefix}${t.name}.`);
      else names.add(`${prefix}${t?.name}`);
    }
  };
  for (const l of lines as any[]) {
    // 객체가 아닌 state는 건너뛴다(예외 방지). 판정은 codexMcpExposure가 형식 미인식으로 막는다
    const st = l?.type === "world_state" && isPlainObject(l.payload?.state) ? l.payload.state : undefined;
    if (st && l.payload.full) stateTools = { ...(st.tools ?? {}) };
    else if (st && "tools" in st) {
      if (st.tools === null) stateTools = {};
      else for (const [k, v] of Object.entries(st.tools ?? {})) {
        if (v === null) delete stateTools[k];
        else stateTools[k] = v;
      }
    }
    if (l?.type === "response_item" && l.payload?.type === "additional_tools" && Array.isArray(l.payload.tools)) walk(l.payload.tools, "");
  }
  const out = new Set([...Object.keys(stateTools).filter((k) => k.startsWith("mcp__")), ...[...names].filter((n) => n.includes("mcp__"))]);
  return [...out].sort();
}

/** exec --json의 thread.started에서 thread id (final 없이 끝난 턴도 세션 기록을 찾을 수 있게) */
export function codexThreadId(raw: unknown[]): string | undefined {
  for (const l of raw as any[]) if (l?.type === "thread.started" && typeof l.thread_id === "string") return l.thread_id;
  return undefined;
}

/** 도구 목록 항목이 해석 가능한 모양인지: 이름이 문자열이고, namespace면 하위 tools가 배열 (재귀) */
function validToolList(tools: unknown): boolean {
  return Array.isArray(tools) && tools.every((t: any) =>
    t && typeof t === "object" && typeof t.name === "string" && (t.type !== "namespace" || validToolList(t.tools)));
}

/** 도구 레코드 중 해석할 수 없는 것이 있는지. 무시하고 넘어가면 형식이 바뀐 Codex에서 노출을 놓치고 clean이 된다 */
function hasUnreadableToolRecord(lines: unknown[]): boolean {
  return (lines as any[]).some((l) => {
    if (l?.type === "response_item" && l.payload?.type === "additional_tools") return !validToolList(l.payload.tools);
    if (l?.type !== "world_state") return false;
    // state가 객체가 아니거나 없으면 도구 상태를 알 수 없다 (건너뛰면 clean이 된다)
    if (!isPlainObject(l.payload) || !isPlainObject(l.payload.state)) return true;
    const st = l.payload.state;
    return "tools" in st && st.tools !== null && !isPlainObject(st.tools);
  });
}

export type ToolNames = { status: "ok"; names: string[] } | { status: "unverifiable"; reason: string };

/**
 * Codex가 모델에 노출한 기본 도구 이름 전부 (additional_tools 합집합). 구조화된 이름은 namespace를 `<ns>.<name>`으로 펼치고,
 * code mode는 도구가 `exec` 설명 안에 `### \`name\`` 표기로만 나오므로(실측 0.169) 설명 속 표기도 모은다.
 * 기록이 없거나 형식을 못 읽거나 파싱 실패 줄이 있으면 검증 불가 (빈 목록을 "없음"으로 통과시키지 않는다).
 */
export function codexExposedToolNames(lines: unknown[], badLines: number): ToolNames {
  if (badLines > 0) return { status: "unverifiable", reason: `세션 기록 파싱 실패 ${badLines}줄` };
  const records = (lines as any[]).filter((l) => l?.type === "response_item" && l.payload?.type === "additional_tools");
  if (!records.length) return { status: "unverifiable", reason: "도구 목록(additional_tools) 기록 없음" };
  if (records.some((r) => !validToolList(r.payload.tools))) return { status: "unverifiable", reason: "도구 기록 형식 미인식" };
  const names = new Set<string>();
  const walk = (tools: any[], prefix: string) => {
    for (const t of tools) {
      if (t.type === "namespace") { walk(t.tools, `${prefix}${t.name}.`); continue; }
      names.add(`${prefix}${t.name}`);
      if (typeof t.description === "string") for (const m of t.description.matchAll(/### `([\w.-]+)`/g)) names.add(m[1]);
    }
  };
  for (const r of records) walk(r.payload.tools, "");
  return { status: "ok", names: [...names].sort() };
}

/** 셸 샌드박스 밖에서 파일을 읽는 이미지 도구(view_image·image_gen)가 있는지. 이름의 마지막 구간으로 본다 */
export function hasImageTool(names: string[]): boolean {
  return names.some((n) => /^(view_image|image_gen)/.test(n.slice(n.lastIndexOf(".") + 1)));
}

export type McpExposure = { status: "clean" } | { status: "exposed"; tools: string[] } | { status: "unverifiable"; reason: string };

/**
 * 이번 턴의 MCP 노출 판정. 증거가 없으면 "0개"가 아니라 검증 불가다(형식 변경·기록 누락을 통과로 보지 않는다).
 * from: 이번 턴 실행 전 기록 길이(resume), badLines: JSON 파싱에 실패해 버린 줄 수.
 * 도구 레코드는 바뀔 때만 기록되므로(실측) 이번 턴 구간이 아니라 파일 어딘가에 additional_tools가 있어야 하고,
 * 이번 턴 구간에 user 메시지가 있어야 이번 턴이 실제로 기록된 것으로 본다.
 */
export function codexMcpExposure(lines: unknown[], from: number, badLines: number): McpExposure {
  if (lines.length === 0) return { status: "unverifiable", reason: "세션 기록 없음" };
  if (badLines > 0) return { status: "unverifiable", reason: `세션 기록 파싱 실패 ${badLines}줄` };
  const isRecord = (l: any, type: string) => l?.type === "response_item" && l.payload?.type === type;
  if (!(lines as any[]).some((l) => isRecord(l, "additional_tools"))) return { status: "unverifiable", reason: "도구 목록(additional_tools) 기록 없음" };
  if (hasUnreadableToolRecord(lines)) return { status: "unverifiable", reason: "도구 기록 형식 미인식" };
  const turnStarted = (lines.slice(from) as any[]).some((l) => isRecord(l, "message") && l.payload.role === "user");
  if (!turnStarted) return { status: "unverifiable", reason: "이번 턴 기록 없음" };
  const tools = codexExposedMcpTools(lines);
  return tools.length ? { status: "exposed", tools } : { status: "clean" };
}
