/**
 * 실측 전용 대조군 입력. 정책(buildRoleInput)이 만들 수 없는 조합을 일부러 만든다: Codex 쓰기 대조군, 지침 격리 없는 토론 입력.
 * server/는 이 파일(scripts/)을 가져오면 안 된다 (test/execution/policy.test.ts가 검사).
 */
import type { AgentRunInput } from "../../server/types.ts";

type Base = { prompt: string; systemPrompt: string; signal: AbortSignal };

/** 쓰기 대조군: 구현자 인자로 사본에 쓰기가 되는지 (Codex 구현자는 정책상 불가지만 대조군으로만 쓴다) */
export const writeControl = (dir: string, b: Base): AgentRunInput =>
  ({ ...b, cwd: dir, writable: true, mode: "execute", execution: { role: "implementer", workspaceDir: dir } });

/** 토론 입력 대조군: 웹 검색이 켜져 있고 지침 격리가 없다 → 웹 호출·상위 지침 로드가 관찰돼야 실측이 유효 */
export const discussControl = (dir: string, b: Base): AgentRunInput =>
  ({ ...b, cwd: dir, referenceDir: dir, mode: "discuss" });
