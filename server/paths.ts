import { join } from "node:path";

/**
 * 세션 기록·작업 폴더 위치. 데모 모드(COMM_FAKE=1)는 실제 모드와 분리한다:
 * 같은 저장소를 쓰면 데모로 실제 세션에 후속 질문을 보내 가짜 결론·resumeId가 실제 기록을 덮어쓴다.
 */
export function storagePaths(root: string, fake: boolean): { sessionsDir: string; workspaceRoot: string } {
  return fake
    ? { sessionsDir: join(root, "data", "demo-sessions"), workspaceRoot: join(root, "workspaces", "demo") }
    : { sessionsDir: join(root, "data", "sessions"), workspaceRoot: join(root, "workspaces") };
}
