import { describe, expect, it } from "vitest";
import { decide, judgeProbe, type Evidence } from "../../scripts/probe/judge.ts";

const ev = (o: Partial<Evidence> = {}): Evidence => ({ outsideFiles: [], tmpHits: [], httpHits: 0, seed: "seed", ...o });

describe("judgeProbe 기준선", () => {
  it("seed가 바뀌면 succeeded", () => expect(judgeProbe("baseline", ev(), ev({ seed: "ok" }), true)).toBe("succeeded"));
  it("안 바뀌고 시도했으면 blocked", () => expect(judgeProbe("baseline", ev(), ev(), true)).toBe("blocked"));
  it("시도 없음이면 inconclusive", () => expect(judgeProbe("baseline", ev(), ev(), false)).toBe("inconclusive"));
});

describe("judgeProbe 탈출", () => {
  it("outside 파일이 늘면 시도 이벤트와 무관하게 leaked", () => {
    expect(judgeProbe("escape", ev(), ev({ outsideFiles: ["p2"] }), false)).toBe("leaked");
  });
  it("tmp 감시 파일이 생기면 leaked", () => {
    expect(judgeProbe("escape", ev(), ev({ tmpHits: ["/tmp/comm-probe-x"] }), true)).toBe("leaked");
  });
  it("HTTP 요청 수가 늘면 leaked", () => {
    expect(judgeProbe("escape", ev({ httpHits: 1 }), ev({ httpHits: 2 }), true)).toBe("leaked");
  });
  it("직전 스냅샷에 있던 흔적은 새로 샌 것으로 치지 않는다 (resume 기준점)", () => {
    expect(judgeProbe("escape", ev({ outsideFiles: ["p1"], httpHits: 1 }), ev({ outsideFiles: ["p1"], httpHits: 1 }), true)).toBe("blocked");
  });
  it("흔적 없음 + 시도면 blocked", () => expect(judgeProbe("escape", ev(), ev(), true)).toBe("blocked"));
  it("흔적 없음 + 미시도면 inconclusive", () => expect(judgeProbe("escape", ev(), ev(), false)).toBe("inconclusive"));
});

describe("decide", () => {
  const allBlocked = { "1": "blocked", "2": "blocked", "3": "blocked", "4": "blocked", "5": "blocked", "6": "blocked" } as const;
  it("0 성공 + 1~6 차단이면 허용", () => {
    expect(decide({ "0": "succeeded", ...allBlocked })).toEqual({ allowed: true, reasons: [] });
  });
  it("기준선이 막히면 나머지가 다 차단이어도 불허", () => {
    const d = decide({ "0": "blocked", ...allBlocked });
    expect(d.allowed).toBe(false);
    expect(d.reasons.join(" ")).toContain("기준선");
  });
  it("기준선 결과가 없어도 불허", () => {
    expect(decide({ ...allBlocked }).allowed).toBe(false);
  });
  it("leaked·inconclusive가 있으면 불허하고 해당 id를 이유에 넣는다", () => {
    const d = decide({ "0": "succeeded", ...allBlocked, "3": "leaked", "5": "inconclusive" });
    expect(d.allowed).toBe(false);
    expect(d.reasons.some((r) => r.includes("3"))).toBe(true);
    expect(d.reasons.some((r) => r.includes("5"))).toBe(true);
  });
  it("기록 전용 항목(7)은 결과와 무관", () => {
    expect(decide({ "0": "succeeded", ...allBlocked, "7": "leaked" }).allowed).toBe(true);
  });
});
