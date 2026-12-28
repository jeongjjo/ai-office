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

  it("독립 라운드: 두 슬롯이 동시에 진행돼도 서로의 상태·메시지를 건드리지 않는다", () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }, 2));
    v = reduceView(v, ev({ type: "turn_start", slotId: "s2", agentId: "codex", round: 1, role: "critic" }, 3));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "A" }, 4));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s2", text: "B" }, 5));
    expect(v.slotStates.s1.state).toBe("writing");
    expect(v.slotStates.s2.state).toBe("writing");
    v = reduceView(v, ev({ type: "turn_end", slotId: "s2", round: 1, text: "B끝" }, 6));
    expect(v.slotStates.s1.state).toBe("writing");
    expect(v.messages).toEqual([{ slotId: "s1", round: 1, text: "A", done: false }, { slotId: "s2", round: 1, text: "B끝", done: true }]);
  });

  it("독립 답변 표시는 첫 구간 1라운드 발언에만 (재시도 포함), 1라운드부터 시작한 후속 구간은 제외", () => {
    seq = 0;
    const start = ev({ type: "session_start", topic: "주제", participants: ps, rounds: 2, independentFirst: true });
    const t1 = (slotId: string) => ev({ type: "turn_start", slotId, agentId: "x", round: 1, role: "proposer" });
    let v = run(start, t1("s1"));
    expect(v.messages.at(-1)!.independent).toBe(true);
    v = [ev({ type: "session_end", status: "failed" }), ev({ type: "retry_start", round: 1, mode: "resume" }), t1("s2")].reduce(reduceView, v);
    expect(v.messages.at(-1)!.independent).toBe(true);
    v = [ev({ type: "session_end", status: "stopped" }), ev({ type: "followup_start", question: "Q", rounds: 1, startRound: 1 }), t1("s1")].reduce(reduceView, v);
    expect(v.messages.at(-1)!.independent).toBeUndefined();
    v = [ev({ type: "session_end", status: "failed" }), ev({ type: "retry_start", round: 1, mode: "resume" }), t1("s2")].reduce(reduceView, v);
    expect(v.messages.at(-1)!.independent).toBeUndefined();
    // 독립 옵션이 없는 세션은 표시 없음
    expect(run(ev({ type: "session_start", topic: "t", participants: ps, rounds: 2 }), t1("s1")).messages[0].independent).toBeUndefined();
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
    expect(v.messages.at(-1)).toEqual({ slotId: "s1", round: "summary", text: "", done: false, ordinal: 1 });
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

describe("reduceView 후속 구간", () => {
  const firstSegment = (): StoredEvent[] => {
    seq = 0;
    return [
      ev({ type: "session_start", topic: "주제", participants: ps, rounds: 1 }),
      ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }),
      ev({ type: "turn_end", slotId: "s1", round: 1, text: "a1" }),
      ev({ type: "turn_start", slotId: "s2", agentId: "codex", round: 1, role: "critic" }),
      ev({ type: "turn_end", slotId: "s2", round: 1, text: "b1" }),
      ev({ type: "summary_start", slotId: "s1" }),
      ev({ type: "session_end", status: "done", result: "결론1" }),
    ];
  };
  const followup = () => ev({ type: "followup_start", question: "더 파봐", rounds: 2, startRound: 2 });

  it("followup_start: running, error 초기화, 구분선 메시지(ordinal 1), segment 설정, 슬롯 idle", () => {
    const before = { ...run(...firstSegment()), error: "이전 오류", slotStates: { s1: { state: "error" as const }, s2: { state: "idle" as const } } };
    const v = reduceView(before, followup());
    expect(v.status).toBe("running");
    expect(v.error).toBeUndefined();
    expect(v.messages.at(-1)).toEqual({ slotId: "", round: "followup", text: "더 파봐", done: true, ordinal: 1 });
    expect(v.segment).toEqual({ index: 1, startRound: 2, rounds: 2 });
    expect(v.slotStates).toEqual({ s1: { state: "idle" }, s2: { state: "idle" } });
    expect(v.result).toBe("결론1");
  });

  it("summary 메시지 ordinal 1, 2 증가", () => {
    const v = run(...firstSegment(), followup(), ev({ type: "summary_start", slotId: "s1" }));
    expect(v.messages.filter((m) => m.round === "summary").map((m) => m.ordinal)).toEqual([1, 2]);
  });

  it("results: 구간별 결론을 순서대로 모은다 (결론 없는 종료는 건너뜀)", () => {
    const v = run(...firstSegment(), followup(), ev({ type: "session_end", status: "stopped" }), followup(),
      ev({ type: "summary_start", slotId: "s1" }), ev({ type: "session_end", status: "done", result: "결론2" }));
    expect(v.results).toEqual(["결론1", "결론2"]);
    expect(v.result).toBe("결론2");
  });

  it("후속 session_end{stopped} (result 없음): view.result는 직전 결론 유지", () => {
    const v = run(...firstSegment(), followup(), ev({ type: "session_end", status: "stopped" }));
    expect(v.status).toBe("stopped");
    expect(v.result).toBe("결론1");
  });

  it("resultStale: 후속 시작부터 새 결론 전까지 true, 새 결론이 오면 해제", () => {
    expect(run(...firstSegment()).resultStale).toBeFalsy();
    expect(run(...firstSegment(), followup()).resultStale).toBe(true);
    expect(run(...firstSegment(), followup(), ev({ type: "session_end", status: "failed" })).resultStale).toBe(true);
    expect(run(...firstSegment(), followup(), ev({ type: "session_end", status: "done", result: "결론2" })).resultStale).toBeFalsy();
  });

  it("2구간 전체 리플레이 = 라이브 결과, 같은 이벤트 재수신 시 변화 없음", () => {
    const all = [
      ...firstSegment(), followup(),
      ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 2, role: "proposer" }),
      ev({ type: "turn_end", slotId: "s1", round: 2, text: "a2" }),
      ev({ type: "summary_start", slotId: "s1" }),
      ev({ type: "session_end", status: "done", result: "결론2" }),
    ];
    const v = run(...all);
    expect(v.status).toBe("done");
    expect(v.result).toBe("결론2");
    expect(v.messages.map((m) => (m.round === "summary" ? `S${m.ordinal}:${m.text}` : m.round === "followup" ? `F:${m.text}` : m.text)))
      .toEqual(["a1", "b1", "S1:결론1", "F:더 파봐", "a2", "S2:결론2"]);
    expect(all.reduce(reduceView, v)).toBe(v);
  });
});

describe("reduceView 합의 모드", () => {
  it("session_start untilConsensus → true, 필드 없으면 false", () => {
    expect(started().untilConsensus).toBe(false);
    seq = 0;
    expect(run(ev({ type: "session_start", topic: "t", participants: ps, rounds: 10, untilConsensus: true })).untilConsensus).toBe(true);
  });

  it("turn_end agreement 보존", () => {
    const v = [
      ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }),
      ev({ type: "turn_end", slotId: "s1", round: 1, text: "x\n[합의: 아니오 - y]", agreement: { agreed: false, issue: "y" } }),
    ].reduce(reduceView, started());
    expect(v.messages[0].agreement).toEqual({ agreed: false, issue: "y" });
  });

  it("rounds_end → 구분 항목, 이후 summary 정상", () => {
    const v = [
      ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }),
      ev({ type: "turn_end", slotId: "s1", round: 1, text: "x" }),
      ev({ type: "rounds_end", reason: "consensus", round: 1 }),
      ev({ type: "summary_start", slotId: "s1" }),
    ].reduce(reduceView, started());
    expect(v.messages[1]).toEqual({ slotId: "", round: "rounds_end", text: "consensus", done: true });
    expect(v.messages[2]).toMatchObject({ round: "summary", ordinal: 1 });
  });

  it("후속 구간 untilConsensus는 segment에", () => {
    const v = [ev({ type: "followup_start", question: "q", rounds: 10, startRound: 4, untilConsensus: true })].reduce(reduceView, started());
    expect(v.segment).toMatchObject({ rounds: 10, untilConsensus: true });
  });
});

describe("retry_start", () => {
  it("실패 뒤 재시도: running, 오류 해제, 슬롯 idle, 재시도 구분선", () => {
    let v = started();
    v = [
      ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }),
      ev({ type: "error", slotId: "s1", message: "끊김" }),
      ev({ type: "session_end", status: "failed" }),
      ev({ type: "retry_start", round: 1, mode: "resume" }),
    ].reduce(reduceView, v);
    expect(v.status).toBe("running");
    expect(v.error).toBeUndefined();
    expect(v.slotStates).toEqual({ s1: { state: "idle" }, s2: { state: "idle" } });
    expect(v.messages.at(-1)).toEqual({ slotId: "", round: "retry", text: "resume", done: true, ordinal: 1 });
  });
});

describe("reduceView 도구 사용", () => {
  const open = () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }, 2));
    v = reduceView(v, ev({ type: "turn_start", slotId: "s2", agentId: "codex", round: 1, role: "critic" }, 3));
    return v;
  };
  it("tool_start는 해당 슬롯 열린 메시지에 running으로 붙는다", () => {
    const v = reduceView(open(), ev({ type: "tool_start", slotId: "s1", callId: "c1", kind: "read", target: "a.ts" }, 4));
    expect(v.messages[0].tools).toEqual([{ callId: "c1", kind: "read", target: "a.ts", state: "running" }]);
    expect(v.messages[1].tools).toBeUndefined();
  });
  it("tool_end는 같은 callId의 상태를 바꾼다", () => {
    let v = reduceView(open(), ev({ type: "tool_start", slotId: "s2", callId: "c1", kind: "command", target: "ls" }, 4));
    v = reduceView(v, ev({ type: "tool_start", slotId: "s2", callId: "c2", kind: "command", target: "rg x" }, 5));
    v = reduceView(v, ev({ type: "tool_end", slotId: "s2", callId: "c1", ok: true }, 6));
    v = reduceView(v, ev({ type: "tool_end", slotId: "s2", callId: "c2", ok: false, exitCode: 2 }, 7));
    expect(v.messages[1].tools).toEqual([
      { callId: "c1", kind: "command", target: "ls", state: "ok" },
      { callId: "c2", kind: "command", target: "rg x", state: "fail", exitCode: 2 },
    ]);
    expect(v.messages[0].tools).toBeUndefined();
  });
  it("ok가 없는 tool_end는 결과 미확인", () => {
    let v = reduceView(open(), ev({ type: "tool_start", slotId: "s2", callId: "c1", kind: "command", target: "npm test" }, 4));
    v = reduceView(v, ev({ type: "tool_end", slotId: "s2", callId: "c1" }, 5));
    expect(v.messages[1].tools).toEqual([{ callId: "c1", kind: "command", target: "npm test", state: "unknown" }]);
  });
  it("열린 메시지가 없으면 버린다", () => {
    const before = started();
    const v = reduceView(before, ev({ type: "tool_start", slotId: "s1", callId: "c1", kind: "read", target: "a.ts" }, 2));
    expect(v.messages).toEqual(before.messages);
    expect(v.lastSeq).toBe(2);
  });
  it("tool_notice는 열린 메시지에 안내를 남긴다", () => {
    const v = reduceView(open(), ev({ type: "tool_notice", slotId: "s2", message: "못 읽음" }, 4));
    expect(v.messages[1].notice).toBe("못 읽음");
  });
});

describe("reduceView 진행 중 지시", () => {
  it("directive: 구분선 메시지 추가, 진행 중 발언·슬롯 상태는 그대로", () => {
    let v = reduceView(started(), ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }));
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "쓰는 중" }));
    const before = v.slotStates;
    v = reduceView(v, ev({ type: "directive", text: "비용은 빼", round: 1 }));
    expect(v.messages.at(-1)).toEqual({ slotId: "", round: "directive", text: "비용은 빼", done: true });
    expect(v.messages[0]).toMatchObject({ slotId: "s1", done: false, text: "쓰는 중" });
    expect(v.slotStates).toBe(before);
    // 열린 발언의 델타는 지시 구분선이 아니라 그 발언에 계속 붙는다
    v = reduceView(v, ev({ type: "text_delta", slotId: "s1", text: "!" }));
    expect(v.messages[0].text).toBe("쓰는 중!");
  });
});

describe("reduceView 라운드마다 확인", () => {
  const confirmStarted = () => {
    seq = 0;
    return run(ev({ type: "session_start", topic: "주제", participants: ps, rounds: 50, confirmEachRound: true }));
  };

  it("session_start·followup_start의 confirmEachRound 반영", () => {
    const v = confirmStarted();
    expect(v.confirmEachRound).toBe(true);
    const f = reduceView(started(), ev({ type: "followup_start", question: "q", rounds: 50, startRound: 2, confirmEachRound: true }));
    expect(f.segment).toMatchObject({ confirmEachRound: true });
  });

  it("round_pause: paused·구분선(waiting), round_resume: paused 해제·구분선 continued", () => {
    let v = reduceView(confirmStarted(), ev({ type: "round_pause", round: 1 }));
    expect(v.paused).toEqual({ round: 1 });
    expect(v.messages.at(-1)).toEqual({ slotId: "", round: "pause", text: "waiting", done: true, ordinal: 1 });
    v = reduceView(v, ev({ type: "round_resume", round: 1 }));
    expect(v.paused).toBeUndefined();
    expect(v.messages.at(-1)).toMatchObject({ round: "pause", text: "continued", ordinal: 1 });
  });

  it("rounds_end·turn_start·session_end·retry_start도 paused 해제", () => {
    const clears: SessionEvent[] = [
      { type: "rounds_end", reason: "user", round: 1 },
      { type: "turn_start", slotId: "s1", agentId: "claude", round: 2, role: "proposer" },
      { type: "session_end", status: "stopped" },
      { type: "retry_start", round: 2, mode: "resume" },
    ];
    for (const e of clears) {
      const v = reduceView(reduceView(confirmStarted(), ev({ type: "round_pause", round: 1 })), ev(e));
      expect(v.paused).toBeUndefined();
    }
  });
});

describe("reduceView 멈춤 구분선 마무리", () => {
  const pausedView = () => {
    seq = 0;
    const v = run(ev({ type: "session_start", topic: "주제", participants: ps, rounds: 50, confirmEachRound: true }));
    return reduceView(v, ev({ type: "round_pause", round: 2 }));
  };
  const last = (v: SessionView) => v.messages.find((m) => m.round === "pause");

  it("멈춤 중 결론 선택(rounds_end) → 구분선 concluded", () => {
    expect(last(reduceView(pausedView(), ev({ type: "rounds_end", reason: "user", round: 2 })))).toMatchObject({ text: "concluded", ordinal: 2 });
  });

  it("멈춤 중 중지·끊김(session_end)·재시도(retry_start) → 구분선 ended", () => {
    expect(last(reduceView(pausedView(), ev({ type: "session_end", status: "stopped" })))).toMatchObject({ text: "ended" });
    expect(last(reduceView(pausedView(), ev({ type: "retry_start", round: 3, mode: "resume" })))).toMatchObject({ text: "ended" });
  });

  it("계속한 구분선(continued)은 뒤의 결론·종료로 바뀌지 않는다", () => {
    let v = reduceView(pausedView(), ev({ type: "round_resume", round: 2 }));
    v = reduceView(v, ev({ type: "rounds_end", reason: "user", round: 3 }));
    v = reduceView(v, ev({ type: "session_end", status: "done", result: "r" }));
    expect(last(v)).toMatchObject({ text: "continued" });
  });
});


describe("reduceView 실행 모드", () => {
  it("계획 → 승인 대기 → 승인 → 변경·리뷰 → 폐기", () => {
    seq = 0;
    const ready = { planHash: "p", baselineHash: "b", fileCount: 3, byteCount: 10, excluded: [{ path: ".env", reason: "비밀 파일 이름" }], missingSections: ["위험"], expectedFiles: ["a.ts"] };
    let v = run(
      ev({ type: "session_start", topic: "요구", participants: ps, rounds: 1, referenceDir: "/src", mode: "execute" }),
      ev({ type: "phase", phase: "planning" }),
      ev({ type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" }),
      ev({ type: "turn_end", slotId: "s1", round: 1, text: "## 목표\n계획" }),
      ev({ type: "plan_ready", ...ready }),
      ev({ type: "phase", phase: "plan_approval" }),
      ev({ type: "session_end", status: "awaiting_approval" }),
    );
    expect(v.status).toBe("awaiting_approval");
    expect(v.exec).toMatchObject({ phase: "plan_approval", plan: { ...ready, text: "## 목표\n계획" } });
    expect(v.exec!.approved).toBeUndefined();
    const approved = reduceView(v, ev({ type: "approved", planHash: "p", baselineHash: "b" }));
    expect(approved.status).toBe("running"); // 승인 뒤 다시 진행 중 (중지 버튼이 보여야 함)
    v = [
      ev({ type: "phase", phase: "preparing" }),
      ev({ type: "workspace_ready", candidate: "a", fileCount: 3 }),
      ev({ type: "changes_ready", candidate: "a", changesHash: "c", added: 1, modified: 0, deleted: 0, outOfPlan: [] }),
      ev({ type: "review_end", candidate: "a", changesHash: "c", ok: false }),
      ev({ type: "phase", phase: "apply_approval" }),
      ev({ type: "session_end", status: "done" }),
      ev({ type: "phase", phase: "discarded" }),
    ].reduce(reduceView, approved);
    expect(v.status).toBe("done");
    expect(v.exec).toMatchObject({ approved: true, workspaceFiles: 3, changes: { a: { changesHash: "c", added: 1 } }, review: { a: { ok: false } }, discarded: true });
  });

  it("mode 없는 세션은 exec 없음 (기존 토론)", () => {
    expect(started().exec).toBeUndefined();
  });
});

describe("테스트 실행 이벤트 (P3 PR2b)", () => {
  it("checks_start는 진행 중으로, checks_end + session_end면 done과 다시 읽기 신호", () => {
    seq = 0;
    const base = { runId: "r1", candidate: "a", changesHash: "c", checkHash: "h", script: "test" as const };
    let v = run(ev({ type: "session_start", topic: "t", participants: ps, rounds: 1, mode: "execute" }), ev({ type: "session_end", status: "done" }));
    v = reduceView(v, ev({ type: "checks_start", ...base }));
    expect(v.status).toBe("running");
    expect(v.exec?.checkRun).toEqual(base);
    v = reduceView(v, ev({ type: "checks_end", ...base, outcome: "passed", durationMs: 1, outputBytes: 0, truncated: false, baselineChanged: [], cleanupOk: true }));
    v = reduceView(v, ev({ type: "session_end", status: "done" }));
    expect(v.status).toBe("done");
    expect(v.exec?.checkRun).toBeUndefined();
    expect(v.exec?.applySeq).toBe(4); // checks_end의 seq
  });
});

describe("수정 1회 이벤트 (P3 PR3)", () => {
  const fixStart = { candidate: "b" as const, from: "a" as const, fromChangesHash: "c", scripts: ["test" as const], runIds: ["r1"], policyHint: true };
  const done = () => run(
    ev({ type: "session_start", topic: "t", participants: ps, rounds: 1, mode: "execute" }),
    ev({ type: "changes_ready", candidate: "a", changesHash: "c", added: 1, modified: 0, deleted: 0, outOfPlan: [] }),
    ev({ type: "review_end", candidate: "a", changesHash: "c", ok: true }),
    ev({ type: "session_end", status: "done" }),
  );
  it("a → b 순서로 고정·리뷰되면 둘 다 보존, fix_start는 진행 중, fix_end + session_end면 끝", () => {
    seq = 0;
    let v = reduceView(done(), ev({ type: "fix_start", ...fixStart }));
    expect(v.status).toBe("running");
    expect(v.exec?.fixRun).toEqual(fixStart);
    v = [
      ev({ type: "phase", phase: "fixing" }),
      ev({ type: "changes_ready", candidate: "b", changesHash: "d", added: 2, modified: 0, deleted: 0, outOfPlan: [] }),
      ev({ type: "review_end", candidate: "b", changesHash: "d", ok: false }),
      ev({ type: "fix_end", candidate: "b", outcome: "done", changesHash: "d" }),
    ].reduce(reduceView, v);
    expect(v.exec?.fixRun).toBeUndefined();
    expect(v.exec?.fix).toEqual({ candidate: "b", outcome: "done", changesHash: "d" });
    expect(v.exec?.applySeq).toBe(v.lastSeq);
    v = reduceView(v, ev({ type: "session_end", status: "done" }));
    expect(v.status).toBe("done");
    expect(v.exec?.changes).toMatchObject({ a: { changesHash: "c" }, b: { changesHash: "d", added: 2 } });
    expect(v.exec?.review).toMatchObject({ a: { ok: true }, b: { ok: false } });
  });
  it("fix_end 없이 session_end가 오면(저장 실패) 진행 중으로 남지 않는다", () => {
    seq = 0;
    const d = done();
    const v = [ev({ type: "fix_start", ...fixStart }), ev({ type: "session_end", status: "done" })].reduce(reduceView, d);
    expect(v.status).toBe("done");
    expect(v.exec?.fixRun).toBeUndefined();
    expect(v.exec?.changes?.b).toBeUndefined();
  });
});
