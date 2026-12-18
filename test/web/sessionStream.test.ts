import { describe, expect, it } from "vitest";
import { connectSessionStream } from "../../web/sessionStream.ts";
import { initialView, reduceView, type SessionView } from "../../web/sessionView.ts";
import type { Participant, SessionEvent, StoredEvent } from "../../server/types.ts";

class FakeES {
  static last: FakeES;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readyState = 0; // 0 CONNECTING, 1 OPEN, 2 CLOSED
  constructor(public url: string) {
    FakeES.last = this;
  }
  close() {
    this.closed = true;
  }
  send(e: SessionEvent, seq: number) {
    this.onmessage?.({ data: JSON.stringify({ ...e, seq, ts: "t" } satisfies StoredEvent) });
  }
}

const ps: Participant[] = [{ slotId: "s1", agentId: "claude", role: "proposer", label: "Claude" }];
const start: SessionEvent = { type: "session_start", topic: "주제", participants: ps, rounds: 1 };
const turn: SessionEvent = { type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" };

function connect() {
  let view: SessionView = initialView;
  const failed: string[] = [];
  const stop = connectSessionStream("/api/sessions/x/events", {
    reset: () => (view = initialView),
    event: (e) => (view = reduceView(view, e)),
    fail: (m) => failed.push(m),
  }, FakeES as never);
  return { es: FakeES.last, view: () => view, stop, failed };
}

describe("connectSessionStream", () => {
  it("서버 비정상 종료 후 재접속: 저장 seq가 이전 델타 seq보다 작아도 종료 이벤트가 반영되고 스트림을 닫는다", () => {
    const { es, view } = connect();
    es.onopen?.();
    es.send(start, 1);
    es.send(turn, 2);
    for (let s = 3; s <= 20; s++) es.send({ type: "text_delta", slotId: "s1", text: "가" }, s);
    // 서버 크래시 → 재시작: 델타는 저장되지 않아 저장 기록은 seq 2까지, markInterrupted가 3으로 종료를 남긴다
    es.onerror?.();
    expect(es.closed).toBe(false); // 진행 중 끊김은 자동 재접속
    es.onopen?.();
    es.send(start, 1);
    es.send(turn, 2);
    es.send({ type: "session_end", status: "interrupted" }, 3);
    expect(view().status).toBe("interrupted");
    expect(view().messages).toHaveLength(1);
    es.onerror?.(); // 끝난 세션은 서버가 스트림을 닫는다
    expect(es.closed).toBe(true);
  });

  it("후속 구간: 리플레이 중 이전 session_end 뒤 followup_start가 오면 끊겨도 재접속한다", () => {
    const { es } = connect();
    es.onopen?.();
    es.send(start, 1);
    es.send({ type: "session_end", status: "done", result: "결론" }, 2);
    es.send({ type: "followup_start", question: "q", rounds: 1, startRound: 2 }, 3);
    es.onerror?.();
    expect(es.closed).toBe(false);
  });

  it("stop()은 연결을 닫는다", () => {
    const { es, stop } = connect();
    stop();
    expect(es.closed).toBe(true);
  });
  it("서버가 연결을 거부해 브라우저가 닫으면(404 등, readyState CLOSED) 실패를 알린다", () => {
    const { es, failed } = connect();
    es.readyState = 2;
    es.onerror?.();
    expect(failed).toHaveLength(1);
    expect(es.closed).toBe(true);
  });
  it("일시적 끊김(재접속 중, readyState CONNECTING)은 실패가 아니다", () => {
    const { es, failed } = connect();
    es.onopen?.();
    es.send(start, 1);
    es.readyState = 0;
    es.onerror?.();
    expect(failed).toEqual([]);
    expect(es.closed).toBe(false);
  });
});

import { streamReducer } from "../../web/useSessionStream.ts";

describe("streamReducer", () => {
  it("fail은 빈 화면 대신 loadError를 남기고, reset이 다시 지운다", () => {
    const v = streamReducer(initialView, { type: "fail", message: "없음" });
    expect(v.loadError).toBe("없음");
    expect(v.status).toBe("idle");
    expect(streamReducer(v, { type: "reset" }).loadError).toBeUndefined();
  });
});
