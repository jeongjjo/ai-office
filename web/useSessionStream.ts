import { useEffect, useReducer } from "react";
import type { StoredEvent } from "../server/types.ts";
import { initialView, reduceView, type SessionView } from "./sessionView.ts";
import { connectSessionStream } from "./sessionStream.ts";

type Action = { type: "reset" } | { type: "event"; e: StoredEvent };

function reducer(v: SessionView, a: Action): SessionView {
  return a.type === "reset" ? initialView : reduceView(v, a.e);
}

/**
 * 세션 SSE를 구독해 화면 상태를 만든다. (재)접속마다 상태를 비우고 서버 리플레이로 다시 만든다(sessionStream.ts).
 * generation: 후속 질문으로 끝난 세션이 다시 시작되면 올려서 재구독한다.
 */
export function useSessionStream(sessionId: string | null, generation = 0): SessionView {
  const [view, dispatch] = useReducer(reducer, initialView);
  useEffect(() => {
    dispatch({ type: "reset" });
    if (!sessionId) return;
    return connectSessionStream(`/api/sessions/${sessionId}/events`, {
      reset: () => dispatch({ type: "reset" }),
      event: (e) => dispatch({ type: "event", e }),
    });
  }, [sessionId, generation]);
  return view;
}
