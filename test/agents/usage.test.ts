import { describe, expect, it } from "vitest";
import { recordClaudeUsage, recordCodexUsage, usageOf } from "../../server/agents/usage.ts";

// 실측 출력에서 줄인 모양 (Claude 2.1.354 stream-json, Codex 0.169 rollout)
const claudeLine = {
  type: "rate_limit_event",
  rate_limit_info: { status: "allowed", unifiedWindows: {
    five_hour: { utilization: 0.4, resetsAt: 1797913200, status: "allowed" },
    seven_day: { utilization: 0.26, resetsAt: 1798408800, status: "allowed" },
  } },
};
const codexRec = {
  type: "event_msg",
  payload: { type: "token_count", info: {}, rate_limits: {
    primary: { used_percent: 1.0, window_minutes: 300, resets_at: 1797914502 },
    secondary: { used_percent: 11.0, window_minutes: 10080, resets_at: 1798415515 },
  } },
};

describe("usage", () => {
  it("Claude rate_limit_event: 비율을 퍼센트로 바꿔 5시간·7일을 저장한다", () => {
    expect(recordClaudeUsage(claudeLine, 5)).toEqual({ at: 5, windows: [
      { label: "5시간", usedPercent: 40, resetsAt: 1797913200 },
      { label: "7일", usedPercent: 26, resetsAt: 1798408800 },
    ] });
    expect(usageOf("claude")?.at).toBe(5);
  });

  it("Codex token_count: 창 길이(분)로 이름을 붙인다", () => {
    expect(recordCodexUsage(codexRec, 7)).toEqual({ at: 7, windows: [
      { label: "5시간", usedPercent: 1, resetsAt: 1797914502 },
      { label: "7일", usedPercent: 11, resetsAt: 1798415515 },
    ] });
    expect(usageOf("codex")?.at).toBe(7);
  });

  it("형식이 다르거나 값이 없으면 무시하고 이전 값을 유지한다", () => {
    recordCodexUsage(codexRec, 1);
    expect(recordCodexUsage({ type: "event_msg", payload: { type: "token_count", rate_limits: null } }, 2)).toBeUndefined();
    expect(recordCodexUsage({ type: "response_item", payload: {} }, 3)).toBeUndefined();
    expect(recordClaudeUsage({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: "x" } } } })).toBeUndefined();
    expect(recordClaudeUsage(null)).toBeUndefined();
    expect(usageOf("codex")?.at).toBe(1);
  });
});
