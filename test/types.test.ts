import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../server/types.ts";

describe("types", () => {
  it("SessionEvent turn_start 형태", () => {
    const e: SessionEvent = { type: "turn_start", slotId: "s1", agentId: "claude", round: 1, role: "proposer" };
    expect(e.type).toBe("turn_start");
  });
});
