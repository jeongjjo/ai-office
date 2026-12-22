import type { UsageLimits, UsageWindow } from "../types.ts";

/**
 * 구독 사용 한도: CLI 출력에서 마지막으로 받은 값. 한도는 계정 단위라 CLI별로 하나만 둔다(같은 CLI 에이전트끼리 공유).
 * shortcut: 메모리에만 둔다 → 서버를 켜고 그 CLI가 한 번 돌기 전엔 표시 없음. 시작 직후 표시가 필요하면 파일로 저장.
 * 둘 다 공식 스키마가 아닌 내부 출력이라 형식이 안 맞으면 조용히 무시한다(토론은 계속).
 */
const latest = new Map<"claude" | "codex", UsageLimits>();

export const usageOf = (cli: "claude" | "codex"): UsageLimits | undefined => latest.get(cli);

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const minutesLabel = (m: number) => (m % 1440 === 0 ? `${m / 1440}일` : m % 60 === 0 ? `${m / 60}시간` : `${m}분`);

function save(cli: "claude" | "codex", windows: UsageWindow[], now: number): UsageLimits | undefined {
  if (!windows.length) return undefined;
  const u = { windows, at: now };
  latest.set(cli, u);
  return u;
}

/** Claude stream-json `rate_limit_event`: `rate_limit_info.unifiedWindows.{five_hour,seven_day}.utilization`(0~1 비율, 실측 2.1.354) */
export function recordClaudeUsage(line: unknown, now = Date.now()): UsageLimits | undefined {
  const o = line as any;
  if (o?.type !== "rate_limit_event") return undefined;
  const w = o.rate_limit_info?.unifiedWindows ?? {};
  const windows = ([["5시간", w.five_hour], ["7일", w.seven_day]] as const).flatMap(([label, x]): UsageWindow[] => {
    const u = num(x?.utilization);
    return u === undefined ? [] : [{ label, usedPercent: u * 100, resetsAt: num(x.resetsAt) }];
  });
  return save("claude", windows, now);
}

/** Codex 실행 기록 `event_msg` token_count의 `rate_limits.{primary,secondary}`(used_percent 0~100, window_minutes, 실측 0.169) */
export function recordCodexUsage(rec: unknown, now = Date.now()): UsageLimits | undefined {
  const r = rec as any;
  if (r?.type !== "event_msg" || r.payload?.type !== "token_count") return undefined;
  const rl = r.payload.rate_limits ?? {};
  const windows = [rl.primary, rl.secondary].flatMap((x): UsageWindow[] => {
    const used = num(x?.used_percent);
    const mins = num(x?.window_minutes);
    return used === undefined || mins === undefined ? [] : [{ label: minutesLabel(mins), usedPercent: used, resetsAt: num(x.resets_at) }];
  });
  return save("codex", windows, now);
}
