import { join } from "node:path";

/**
 * 세션 기록·작업 폴더 위치. 데모 모드(COMM_FAKE=1)는 실제 모드와 분리한다:
 * 같은 저장소를 쓰면 데모로 실제 세션에 후속 질문을 보내 가짜 결론·resumeId가 실제 기록을 덮어쓴다.
 */
export function storagePaths(
  root: string,
  fake: boolean,
): { sessionsDir: string; workspaceRoot: string; agentsFile: string; threadsDir: string } {
  // 등록 에이전트·로컬 LLM 대화 기록도 분리한다: 데모에서 등록한 에이전트가 실제 목록에 섞이지 않게
  return fake
    ? {
        sessionsDir: join(root, "data", "demo-sessions"), workspaceRoot: join(root, "workspaces", "demo"),
        agentsFile: join(root, "data", "demo-agents.json"), threadsDir: join(root, "data", "demo-llm-threads"),
      }
    : {
        sessionsDir: join(root, "data", "sessions"), workspaceRoot: join(root, "workspaces"),
        agentsFile: join(root, "data", "agents.json"), threadsDir: join(root, "data", "llm-threads"),
      };
}
