import { describe, expect, it } from "vitest";
import { storagePaths } from "../../server/paths.ts";

describe("storagePaths", () => {
  it("실제 모드: data/sessions, workspaces", () => {
    expect(storagePaths("/r", false)).toEqual({
      sessionsDir: "/r/data/sessions", workspaceRoot: "/r/workspaces", agentsFile: "/r/data/agents.json", threadsDir: "/r/data/llm-threads",
    });
  });
  it("데모 모드는 실제 기록·작업 폴더와 겹치지 않는다 (실제 세션 재개·덮어쓰기 방지)", () => {
    const real = storagePaths("/r", false);
    const demo = storagePaths("/r", true);
    expect(demo.sessionsDir).not.toBe(real.sessionsDir);
    expect(demo.sessionsDir.startsWith(real.sessionsDir + "/")).toBe(false);
    expect(demo.workspaceRoot).not.toBe(real.workspaceRoot);
    expect(demo).toEqual({
      sessionsDir: "/r/data/demo-sessions", workspaceRoot: "/r/workspaces/demo", agentsFile: "/r/data/demo-agents.json", threadsDir: "/r/data/demo-llm-threads",
    });
  });
});
