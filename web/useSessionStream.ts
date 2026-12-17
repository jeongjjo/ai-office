import { useEffect, useReducer } from "react";
import type { StoredEvent } from "../server/types.ts";
import { initialView, reduceView, type SessionView } from "./sessionView.ts";

type Action = { type: "reset" } | { type: "event"; e: StoredEvent };

function reducer(v: SessionView, a: Action): SessionView {
  return a.type === "reset" ? initialView : reduceView(v, a.e);
}

/**
 * 세션 SSE를 구독해 화면 상태를 만든다. 재접속 시 서버가 리플레이하고 reducer가 seq로 중복을 거른다.
 * generation: 후속 질문으로 끝난 세션이 다시 시작되면 올려서 재구독한다.
 */
export function useSessionStream(sessionId: string | null, generation = 0): SessionView {
  const [view, dispatch] = useReducer(reducer, initialView);
  useEffect(() => {
    dispatch({ type: "reset" });
    if (!sessionId) return;
    const es = new EventSource(`/api/sessions/${sessionId}/events`);
    let ended = false;
    es.onmessage = (m) => {
      const e = JSON.parse(m.data) as StoredEvent;
      // 리플레이에 이전 구간의 session_end가 섞이므로 마지막으로 받은 이벤트 기준으로 판정한다
      ended = e.type === "session_end";
      dispatch({ type: "event", e });
    };
    // 끝난 세션은 서버가 스트림을 닫는다 → 재접속하지 않는다. 진행 중 끊김은 브라우저 자동 재접속에 맡긴다.
    es.onerror = () => {
      if (ended) es.close();
    };
    return () => es.close();
  }, [sessionId, generation]);
  return view;
}
