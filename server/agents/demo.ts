import { FakeAgent } from "./fake.ts";
import { isConsensusPrompt, isSummaryPrompt } from "../orchestrator/prompts.ts";
import type { AgentAdapter, AgentConfig, AgentEvent } from "../types.ts";

const DEMO_RESULT = "## 결론 요약\n데모 결론입니다.\n\n## 근거\n- 데모 근거\n\n## 남은 이견\n- 없음\n\n## 다음 액션\n- 실제 CLI로 실행해보기";

/**
 * COMM_FAKE=1: 실제 CLI 대신 지연 있는 가짜 발언으로 UI를 확인하는 데모 모드.
 * 결론 요청은 프롬프트 시작 문구로 판별한다 — 섹션 제목을 프롬프트 전체에서 찾으면, 직전 결론을 담은 후속 턴까지 결론으로 오인한다.
 */
export function demoAdapter(cfg: AgentConfig, delayMs = 120): AgentAdapter {
  return new FakeAgent(cfg.id, (input, n) => {
    const text = isSummaryPrompt(input.prompt)
      ? DEMO_RESULT
      : `**${cfg.displayName}** 데모 발언 #${n + 1}. 이 문장은 스트리밍처럼 조금씩 나타납니다. 실제 실행에서는 CLI 응답이 여기에 표시됩니다.` +
        // 합의 모드: 첫 발언만 쟁점을 남기고 이후 합의 → 2라운드쯤 결론으로 간다
        (isConsensusPrompt(input.prompt) ? `\n\n${n === 0 ? "[합의: 아니오 - 데모 쟁점]" : "[합의: 예]"}` : "");
    const chunks = text.match(/.{1,12}/gs) ?? [text];
    const events: AgentEvent[] = [
      { type: "status", state: "thinking" },
      { type: "status", state: "tool", detail: "웹 검색" },
      // 발언 카드의 도구 사용 목록 확인용
      { type: "tool_start", callId: `d${n}-r`, kind: "read", target: "server/http.ts" },
      { type: "tool_end", callId: `d${n}-r`, ok: true },
      { type: "tool_start", callId: `d${n}-c`, kind: "command", target: 'rg -n "referencePin" server' },
      { type: "tool_end", callId: `d${n}-c`, ok: true, exitCode: 0 },
      { type: "tool_start", callId: `d${n}-w`, kind: "web", target: "fastify host header check" },
      { type: "tool_end", callId: `d${n}-w`, ok: true },
      ...chunks.map((c) => ({ type: "text_delta" as const, text: c })),
      { type: "final", text, resumeId: `demo-${cfg.id}` },
    ];
    return events;
  }, delayMs);
}
