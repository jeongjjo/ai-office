import { describe, expect, it } from "vitest";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentManager, draftToInput, emptyDraft } from "../../web/components/AgentManager.tsx";
import { DEFAULT_LOCAL_BASE_URL as WEB_DEFAULT } from "../../web/agentStatus.ts";
import { DEFAULT_LOCAL_BASE_URL as SERVER_DEFAULT } from "../../server/agents/openaiCompat.ts";
import type { AgentInfo } from "../../server/types.ts";

const info = (patch: Partial<AgentInfo>): AgentInfo =>
  ({
    id: "a", displayName: "A", avatar: "a", color: "#000000", adapter: "claude-cli",
    status: { state: "ok" }, available: true, capabilities: { readFiles: true }, ...patch,
  }) as AgentInfo;

describe("AgentManager 폼 값", () => {
  it("로컬 LLM 기본 주소는 서버 기본값과 같다", () => {
    expect(WEB_DEFAULT).toBe(SERVER_DEFAULT);
    expect(emptyDraft("openai-compat").baseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  it("CLI는 빈 모델도 빈 문자열로 보낸다 (수정 시 모델 지정 해제), 주소는 보내지 않는다", () => {
    const input = draftToInput({ ...emptyDraft("claude-cli"), displayName: "X", model: "  " }) as Record<string, unknown>;
    expect(input.model).toBe("");
    expect("baseUrl" in input).toBe(false);
    expect(input.adapter).toBe("claude-cli");
  });

  it("로컬 LLM은 주소·모델을 보낸다", () => {
    const input = draftToInput({ ...emptyDraft("openai-compat"), displayName: "L", model: "llama3" });
    expect(input).toMatchObject({ adapter: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1", model: "llama3" });
  });
});

describe("AgentManager 목록", () => {
  const render = (agents: AgentInfo[]) =>
    renderToStaticMarkup(createElement(AgentManager, { dialogRef: createRef<HTMLDialogElement>(), agents, onChanged() {} }));

  it("기본 에이전트는 잠금 표시, 수정·숨김 버튼 없음", () => {
    const html = render([info({ id: "claude", displayName: "Claude", builtin: true })]);
    expect(html).toContain("기본");
    expect(html).not.toContain("숨기기");
    expect(html).not.toContain(">수정<");
  });

  it("사용자 에이전트: 숨기기 / 숨긴 것은 다시 표시", () => {
    expect(render([info({ id: "u1" })])).toContain("숨기기");
    expect(render([info({ id: "u2", hidden: true })])).toContain("다시 표시");
  });

  it("문제 있는 에이전트는 상태와 해결 방법을 보여준다", () => {
    const html = render([info({ status: { state: "no_model", hint: "모델이 없음 — 예: ollama pull qwen" }, available: false })]);
    expect(html).toContain("모델 없음");
    expect(html).toContain("ollama pull qwen");
  });
});
