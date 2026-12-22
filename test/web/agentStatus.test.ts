import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { reconcileSelection, statusLabel, unavailableReason, usageText, visibleAgents } from "../../web/agentStatus.ts";
import { AgentStatusBar } from "../../web/components/AgentStatusBar.tsx";
import type { AgentInfo, AgentStatus } from "../../server/types.ts";

const agent = (patch: Partial<AgentInfo> & { status: AgentStatus }): AgentInfo =>
  ({
    id: "a", displayName: "A", avatar: "a", color: "#000000", adapter: "claude-cli",
    capabilities: { readFiles: true }, ...patch, available: patch.status.state === "ok",
  }) as AgentInfo;

describe("statusLabel", () => {
  it.each([
    ["ok", "연결됨"], ["missing", "미설치"], ["auth", "로그인 필요"],
    ["unreachable", "연결 안 됨"], ["no_model", "모델 없음"], ["error", "오류"],
  ] as const)("%s → %s", (state, label) => {
    expect(statusLabel(state === "ok" ? { state } : { state, hint: "" })).toBe(label);
  });
});

describe("unavailableReason", () => {
  it("ok면 null, 아니면 상태 문구", () => {
    expect(unavailableReason(agent({ status: { state: "ok" } }), { referenceDir: false })).toBeNull();
    expect(unavailableReason(agent({ status: { state: "auth", hint: "x" } }), { referenceDir: false })).toBe("로그인 필요");
  });
  it("참고 폴더가 있으면 파일을 못 읽는 에이전트는 선택 불가", () => {
    const llm = agent({ status: { state: "ok" }, adapter: "openai-compat", capabilities: { readFiles: false } } as any);
    expect(unavailableReason(llm, { referenceDir: true })).toBe("참고 폴더 미지원");
    expect(unavailableReason(llm, { referenceDir: false })).toBeNull();
  });
});

describe("AgentStatusBar", () => {
  const render = (agents: AgentInfo[]) =>
    renderToStaticMarkup(createElement(AgentStatusBar, { agents, refreshing: false, onRefresh() {}, onManage() {} }));

  it("숨긴 에이전트는 표시하지 않는다", () => {
    expect(visibleAgents([agent({ id: "h", hidden: true, status: { state: "ok" } })])).toEqual([]);
    expect(render([agent({ displayName: "숨김이", hidden: true, status: { state: "ok" } })])).not.toContain("숨김이");
  });

  it("문제 있는 에이전트만 안내 줄: 이름 · 상태 · 해결 방법", () => {
    const html = render([
      agent({ id: "c", displayName: "Claude", status: { state: "ok" } }),
      agent({ id: "x", displayName: "Codex", status: { state: "auth", hint: "터미널에서 codex login" } }),
    ]);
    expect(html).toContain("Codex: 로그인 필요 — 터미널에서 codex login");
    expect(html).not.toContain("Claude: ");
  });
});

describe("reconcileSelection", () => {
  const ok = (id: string) => agent({ id, status: { state: "ok" } });
  it("목록에서 사라진(숨긴) 에이전트 선택은 선택 가능한 첫 에이전트로 바꾼다", () => {
    expect(reconcileSelection(["gone", "b"], [ok("a"), ok("b")])).toEqual(["a", "b"]);
  });
  it("목록에 있는 선택은 상태와 무관하게 유지 (사용자가 고른 것)", () => {
    const down = agent({ id: "x", status: { state: "auth", hint: "" } });
    expect(reconcileSelection(["x"], [ok("a"), down])).toEqual(["x"]);
  });
  it("바뀐 게 없으면 같은 배열을 돌려준다 (불필요한 렌더 방지)", () => {
    const ids = ["a"];
    expect(reconcileSelection(ids, [ok("a")])).toBe(ids);
  });
});

describe("usageText", () => {
  it("남은 비율(0~100으로 자름)과 몇 분 전 값인지 보여준다", () => {
    const u = { at: 0, windows: [{ label: "5시간", usedPercent: 40.4 }, { label: "7일", usedPercent: 120, resetsAt: 1798408800 }] };
    const r = usageText(u, 3 * 60_000);
    expect(r.text).toBe("남은 한도 5시간 60% · 7일 0%");
    expect(r.title).toMatch(/^7일 리셋 .+\n3분 전 기준$/);
    expect(usageText(u, 0).title).toMatch(/방금 기준$/);
  });

  it("상태 줄은 한도가 있는 에이전트만 한 줄 보여준다", () => {
    const html = renderToStaticMarkup(createElement(AgentStatusBar, {
      agents: [agent({ status: { state: "ok" }, usage: { at: Date.now(), windows: [{ label: "5시간", usedPercent: 25 }] } }),
        agent({ id: "b", displayName: "B", status: { state: "ok" } })],
      refreshing: false, onRefresh() {}, onManage() {},
    }));
    expect(html).toContain("A: 남은 한도 5시간 75%");
    expect(html.match(/agent-usage/g)).toHaveLength(1);
  });
});
