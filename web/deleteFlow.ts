/**
 * 삭제 확인 뒤 흐름. 성공·실패와 상관없이 목록을 다시 받는다: 중간에 실패하면 서버가 deletePending을 남기므로
 * 목록을 갱신해야 "삭제 미완료" 배지와 후속 질문·재시도·보관 제한이 바로 보인다 (안 그러면 새로고침 전까지 옛 상태).
 * 갱신은 기다리지 않는다: 목록 요청이 멈춰도 삭제 결과·오류가 바로 확인 창에 전달돼야 다시 시도할 수 있다.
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
    void deps.refresh().catch(() => {});
  }
}
