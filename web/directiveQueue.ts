/** 이 화면에서 보낸 지시. after = 보낼 때 기록에 이미 있던 지시 수 (그 뒤에 저장된 지시만 반영으로 본다) */
export interface SentDirective {
  text: string;
  after: number;
}

/**
 * 아직 저장(directive 이벤트)되지 않은 내 지시 수. 보낸 뒤 저장된 지시 중 같은 문구를 하나씩 짝지어 뺀다.
 * 세션 전체 지시 수로 빼면 다른 탭에서 보낸 지시나 새로고침 전 지시까지 차감돼 대기가 사라진다.
 */
export function pendingCount(sent: SentDirective[], directives: string[]): number {
  const used = new Set<number>();
  let pending = 0;
  for (const s of sent) {
    const i = directives.findIndex((d, idx) => idx >= s.after && !used.has(idx) && d === s.text);
    if (i >= 0) used.add(i);
    else pending++;
  }
  return pending;
}

/** 전송 성공 시 입력칸: 보낸 문구 그대로면 비우고, 전송 중 고쳐 쓴 입력은 남긴다 */
export const clearIfUnchanged = (current: string, submitted: string) => (current.trim() === submitted ? "" : current);
