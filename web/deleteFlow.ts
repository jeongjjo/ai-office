/**
 * 삭제 확인 뒤 흐름. 성공·실패와 상관없이 목록을 다시 받는다: 중간에 실패하면 서버가 deletePending을 남기므로
 * 목록을 갱신해야 "삭제 미완료" 배지와 후속 질문·재시도·보관 제한이 바로 보인다 (안 그러면 새로고침 전까지 옛 상태).
 * 오류는 그대로 던져 확인 창이 보여준다.
 */
export async function runDelete(
  id: string,
  selected: string | null,
  deps: { del(id: string): Promise<void>; onDeletedSelected(): void; refresh(): Promise<unknown> },
): Promise<void> {
  try {
    await deps.del(id);
    if (id === selected) deps.onDeletedSelected();
  } finally {
    await deps.refresh();
  }
}
