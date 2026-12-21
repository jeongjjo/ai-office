import { describe, expect, it } from "vitest";
import { consumeTurn } from "../../scripts/probe/turn.ts";
import type { AgentEvent } from "../../server/types.ts";

describe("consumeTurn", () => {
  it("첫 error에서 소비를 멈춘다 (소스 정리 = CLI 종료)", async () => {
    let cleaned = false;
    let after = false;
    async function* src(): AsyncIterable<AgentEvent> {
      try {
        yield { type: "status", state: "thinking" };
        yield { type: "error", message: "MCP 도구 호출 차단: x.y", fatal: true };
        after = true;
        yield { type: "final", text: "끝" };
      } finally {
        cleaned = true;
      }
    }
    expect(await consumeTurn(src())).toEqual({ error: "MCP 도구 호출 차단: x.y", fatal: true });
    expect(after).toBe(false);
    expect(cleaned).toBe(true);
  });

  it("final이면 text·resumeId", async () => {
    async function* src(): AsyncIterable<AgentEvent> {
      yield { type: "final", text: "ok", resumeId: "t1" };
    }
    expect(await consumeTurn(src())).toEqual({ final: "ok", resumeId: "t1" });
  });

  it("fatal 아닌 error는 fatal 없이", async () => {
    async function* src(): AsyncIterable<AgentEvent> {
      yield { type: "error", message: "turn.failed" };
    }
    expect(await consumeTurn(src())).toEqual({ error: "turn.failed" });
  });
});
