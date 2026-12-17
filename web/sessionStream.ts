import type { StoredEvent } from "../server/types.ts";

type ESLike = {
  onopen: (() => void) | null;
  onmessage: ((m: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
};

/**
 * 세션 SSE 연결. 서버는 (재)접속마다 저장된 기록 전체를 리플레이한다.
 * 연결이 열릴 때마다 화면 상태를 비우고 리플레이로 다시 만든다: 서버가 비정상 종료되면 저장되지 않은
 * 델타가 쓴 seq만큼 번호가 되돌아가므로, 이전 lastSeq로 중복을 거르면 종료 이벤트를 버리게 된다.
 * 끝난 세션은 서버가 스트림을 닫는다 → 마지막으로 받은 이벤트가 session_end면 재접속하지 않는다.
 * (후속 질문으로 리플레이에 이전 구간 session_end가 섞이므로 "본 적 있는지"가 아니라 "마지막인지"로 판단)
 */
export function connectSessionStream(
  url: string,
  on: { reset: () => void; event: (e: StoredEvent) => void },
  ES: new (url: string) => ESLike = EventSource as never,
): () => void {
  const es = new ES(url);
  let ended = false;
  es.onopen = () => {
    ended = false;
    on.reset();
  };
  es.onmessage = (m) => {
    const e = JSON.parse(m.data) as StoredEvent;
    ended = e.type === "session_end";
    on.event(e);
  };
  es.onerror = () => {
    if (ended) es.close();
  };
  return () => es.close();
}
