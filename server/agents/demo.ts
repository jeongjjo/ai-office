import { FakeAgent } from "./fake.ts";
import { isConsensusPrompt, isSummaryPrompt } from "../orchestrator/prompts.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLAN_PROMPT_PREFIX } from "../execution/prompts.ts";
import type { AgentAdapter, AgentConfig, AgentEvent, AgentRunInput } from "../types.ts";

const DEMO_PLAN = "## 목표\n데모 파일을 추가한다.\n\n## 변경할 파일\n- `comm-demo.txt`\n\n## 구현 단계\n1. 파일 작성\n\n## 검증 방법\n- 파일 내용 확인\n\n## 위험\n- 없음";

/** 예제 프로젝트(scripts/demo-project, docs/demo.md): sub 추가 + 새 테스트 → 테스트 실행·면제까지 화면에서 이어진다 */
const CALC = "src/calc.js";
const CALC_PLAN = "## 목표\n계산 모듈에 뺄셈 `sub`를 추가한다.\n\n## 변경할 파일\n- `src/calc.js`\n- `test/sub.test.js`\n\n## 구현 단계\n1. `sub(a, b)` 추가·내보내기\n2. 테스트 추가\n\n## 검증 방법\n- `npm run typecheck`, `npm test`\n\n## 위험\n- 없음";
const SUB_TEST = 'const test = require("node:test");\nconst assert = require("node:assert");\nconst { sub } = require("../src/index.js");\n\ntest("sub", () => assert.strictEqual(sub(5, 3), 2));\n';

/** 실행 모드 데모: 계획 요청이면 섹션을 갖춘 계획, 구현자면 사본(cwd)에 파일을 쓰고, 검토자면 형식 맞춘 지적 한 줄 */
function demoExecText(input: AgentRunInput): string | undefined {
  // 계획자는 원본을 참고 폴더로, 구현자·검토자는 사본을 작업 폴더로 본다
  const calc = [input.referenceDir, input.execution?.workspaceDir].some((d) => d && existsSync(join(d, CALC)));
  if (input.prompt.startsWith(PLAN_PROMPT_PREFIX)) return calc ? CALC_PLAN : DEMO_PLAN;
  if (input.execution?.role === "implementer") {
    const ws = input.execution.workspaceDir;
    if (calc) {
      const src = readFileSync(join(ws, CALC), "utf8").replace("module.exports = { add };", "function sub(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add, sub };");
      writeFileSync(join(ws, CALC), src);
      writeFileSync(join(ws, "test", "sub.test.js"), SUB_TEST);
      return "`src/calc.js`에 `sub`를 추가하고 `test/sub.test.js`를 만들었습니다.";
    }
    writeFileSync(join(ws, "comm-demo.txt"), "데모 구현 결과\n");
    return "`comm-demo.txt`를 추가했습니다.";
  }
  if (input.execution?.role === "reviewer") return calc ? "- [low] src/calc.js:5 - 데모 지적: 인자 타입 검사가 없다" : "- [low] comm-demo.txt:1 - 데모 지적: 내용이 짧다";
  return undefined;
}

const DEMO_RESULT = "## 결론 요약\n데모 결론입니다.\n\n## 근거\n- 데모 근거\n\n## 남은 이견\n- 없음\n\n## 다음 액션\n- 실제 CLI로 실행해보기";

/**
 * COMM_FAKE=1: 실제 CLI 대신 지연 있는 가짜 발언으로 UI를 확인하는 데모 모드.
 * 결론 요청은 프롬프트 시작 문구로 판별한다 — 섹션 제목을 프롬프트 전체에서 찾으면, 직전 결론을 담은 후속 턴까지 결론으로 오인한다.
 */
export function demoAdapter(cfg: AgentConfig, delayMs = 120): AgentAdapter {
  return new FakeAgent(cfg.id, (input, n) => {
    const text = demoExecText(input) ?? (isSummaryPrompt(input.prompt)
      ? DEMO_RESULT
      : `**${cfg.displayName}** 데모 발언 #${n + 1}. 이 문장은 스트리밍처럼 조금씩 나타납니다. 실제 실행에서는 CLI 응답이 여기에 표시됩니다.` +
        // 합의 모드: 첫 발언만 쟁점을 남기고 이후 합의 → 2라운드쯤 결론으로 간다
        (isConsensusPrompt(input.prompt) ? `\n\n${n === 0 ? "[합의: 아니오 - 데모 쟁점]" : "[합의: 예]"}` : ""));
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
