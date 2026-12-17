import { describe, expect, it } from "vitest";
import { initialView, reduceView, type SessionView } from "../../web/sessionView.ts";
import type { Participant, SessionEvent, StoredEvent } from "../../server/types.ts";

const ps: Participant[] = [
  { slotId: "s1", agentId: "claude", role: "proposer", label: "Claude" },
  { slotId: "s2", agentId: "codex", role: "critic", label: "Codex" },
];
let seq = 0;
const ev = (e: SessionEvent, s = ++seq): StoredEvent => ({ ...e, seq: s, ts: "t" });
const run = (...es: StoredEvent[]) => es.reduce(reduceView, initialView);
const started = () => {
  seq = 0;
  return run(ev({ type: "session_start", topic: "주제", participants: ps, rounds: 3 }));
};

describe("reduceView", () => {
  it("session_start: 참가자·라운드·running, 모든 슬롯 idle", () => {
    const v = started();
    expect(v.participants).toEqual(ps);
    expect(v.rounds).toBe(3);
    expect(v.status).toBe("running");
    expect(v.slotStates).toEqual({ s1: { state: "idle" }, s2: { state: "idle" } });
  });

  it("turn_start: 해당 슬롯 thinking, currentRound 갱신, 진행 중 메시지 추가", () => {
    const v = reduceView(started(), ev({ type: "turn_start", slotId: "s2", agentId: "codex", round: 2, role: "critic" }));
    expect(v.slotStates.s2.state).toBe("thinking");
    expect(v.slotStates.s1.state).toBe("idle");
    expect(v.currentRound).toBe(2);
    expect(v.messages).toEqual([{ slotId: "s2", round: 2, text: "", done: false }]);
  });

  it("status tool은 detail 반영, text_delta는 writing + 누적", () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }));
    v = reduceView(v, ev({ type: "status", slotId: "s1", state: "tool", detail: "웹 검색" }));
    expect(v.slotStates.s1).toEqual({ state: "tool", detail: "웹 검색" });
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "안녕" }));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "하세요" }));
    expect(v.slotStates.s1.state).toBe("writing");
    expect(v.messages[0].text).toBe("안녕하세요");
  });

  it("turn_end: 텍스트 교체, done, 슬롯 idle", () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "중간" }));
    v = reduceView(v, ev({ type: "turn_end", slotId: "s1", round: 1, text: "최종" }));
    expect(v.messages[0]).toEqual({ slotId: "s1", round: 1, text: "최종", done: true });
    expect(v.slotStates.s1.state).toBe("idle");
  });

  it("summary_start: summary 메시지 추가, session_end done: 결과·모든 슬롯 idle", () => {
    let v = reduceView(started(), ev({ type: "summary_start", slotId: "s1" }));
    expect(v.messages.at(-1)).toEqual({ slotId: "s1", round: "summary", text: "", done: false });
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "결" }));
    v = reduceView(v, ev({ type: "session_end", status: "done", result: "결론" }));
    expect(v.status).toBe("done");
    expect(v.result).toBe("결론");
    expect(v.messages.at(-1)).toMatchObject({ round: "summary", text: "결론", done: true });
    expect(Object.values(v.slotStates).every((s) => s.state === "idle")).toBe(true);
  });

  it("error{slotId}: 그 슬롯 error, view.error 설정", () => {
    const v = reduceView(started(), ev({ type: "error", slotId: "s2", message: "Codex: 빈 응답" }));
    expect(v.slotStates.s2.state).toBe("error");
    expect(v.error).toBe("Codex: 빈 응답");
  });

  it("seq <= lastSeq 이벤트는 무시 (재접속 중복 방지), 소수 seq 허용", () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }, 2));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "복원" }, 2.5));
    const before: SessionView = v;
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "중복" }, 2));
    expect(v).toBe(before);
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "+라이브" }, 3));
    expect(v.messages[0].text).toBe("복원+라이브");
  });

  it("replace 델타는 누적하지 않고 텍스트를 교체한다 (진행 중 자동 재접속)", () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }, 2));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "abc" }, 3));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "abc", replace: true }, 3.5));
    expect(v.messages[0].text).toBe("abc");
  });

describe("reduceView 참고 폴더", () => {
  it("session_start의 referenceDir를 보관한다", () => {
    const v = reduceView(initialView, { type: "session_start", topic: "t", participants: ps, rounds: 1, referenceDir: "/repo", seq: 1, ts: "t" });
    expect(v.referenceDir).toBe("/repo");
  });
});
});
