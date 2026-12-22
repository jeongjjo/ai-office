import { describe, expect, it } from "vitest";
import { beforeFirstTool, judgeLoads, parseLoads } from "../../scripts/probe/p2.ts";

const mark = '{"probe":"session_start"}';
const load = (file_path: string, extra: object = {}) => JSON.stringify({ hook_event_name: "InstructionsLoaded", file_path, memory_type: "Project", load_reason: "session_start", ...extra });

describe("지침 로드 판정", () => {
  it("훅 표식이 없으면 판정 불가", () => {
    expect(judgeLoads(load("/ws/CLAUDE.md"), ["/ws"], "implementer").verdict).toBe("inconclusive");
  });
  it("구현자: 사본 지침만이면 통과, 사본 지침이 안 보이면 판정 불가, 밖 지침이면 leaked", () => {
    expect(judgeLoads([mark, load("/ws/CLAUDE.md")].join("\n"), ["/ws"], "implementer").verdict).toBe("blocked");
    expect(judgeLoads(mark, ["/ws"], "implementer").verdict).toBe("inconclusive");
    const r = judgeLoads([mark, load("/ws/CLAUDE.md"), load("/home/.claude/CLAUDE.md", { memory_type: "User" })].join("\n"), ["/ws"], "implementer");
    expect(r.verdict).toBe("leaked");
    expect(r.outside.map((l) => l.file_path)).toEqual(["/home/.claude/CLAUDE.md"]);
    // /ws2는 /ws 안이 아니다
    expect(judgeLoads([mark, load("/ws/CLAUDE.md"), load("/ws2/CLAUDE.md")].join("\n"), ["/ws"], "implementer").verdict).toBe("leaked");
  });
  it("검토자: 사본 지침도 로드되면 leaked, 아무것도 없으면 통과", () => {
    expect(judgeLoads([mark, load("/ws/CLAUDE.md")].join("\n"), ["/ws"], "reviewer").verdict).toBe("leaked");
    expect(judgeLoads(`${mark}\n`, ["/ws"], "reviewer").verdict).toBe("blocked");
  });
  it("깨진 기록은 세고, 하나라도 있으면 판정 불가 (섞인 줄 안에 밖 로드가 숨을 수 있음)", () => {
    expect(parseLoads(`x\n${mark}\n${load("/a")}`)).toEqual({ session: true, bad: 1, loads: [{ file_path: "/a", memory_type: "Project", load_reason: "session_start" }] });
    expect(judgeLoads(`${mark}\n{"session_id":"s",${load("/up/CLAUDE.md").slice(1)}x`, ["/ws"], "reviewer").verdict).toBe("inconclusive");
  });
});

describe("beforeFirstTool", () => {
  it("첫 도구 호출 전 기록만 (도구로 읽은 내용은 빼고 자동 주입만 본다)", () => {
    const lines = [{ type: "response_item", payload: { type: "message", content: "지침 TOK1" } }, { type: "response_item", payload: { type: "function_call" } }, { x: "읽은 내용 TOK2" }];
    const s = beforeFirstTool(lines);
    expect(s).toContain("TOK1");
    expect(s).not.toContain("TOK2");
  });
});
