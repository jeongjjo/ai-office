import { describe, expect, it, vi } from "vitest";
import { runDelete } from "../../web/deleteFlow.ts";

describe("runDelete (삭제 확인 후 흐름)", () => {
  it("성공: 지우고, 보던 세션이면 onDeletedSelected, 목록 갱신", async () => {
    const calls: string[] = [];
    await runDelete("a", "a", {
      del: async () => void calls.push("del"),
      onDeletedSelected: () => void calls.push("clear"),
      refresh: async () => void calls.push("refresh"),
    });
    expect(calls).toEqual(["del", "clear", "refresh"]);
  });

  it("다른 세션을 지우면 보던 화면은 그대로", async () => {
    const clear = vi.fn();
    await runDelete("a", "b", { del: async () => {}, onDeletedSelected: clear, refresh: async () => {} });
    expect(clear).not.toHaveBeenCalled();
  });

  it("목록 갱신이 끝나지 않아도 삭제 결과·오류는 바로 전달된다", async () => {
    const hang = () => new Promise<void>(() => {});
    const quick = <T>(p: Promise<T>) => Promise.race([p, new Promise<"hang">((r) => setTimeout(() => r("hang"), 200))]);
    expect(await quick(runDelete("a", "b", { del: async () => {}, onDeletedSelected: () => {}, refresh: hang }))).toBeUndefined();
    const failed = runDelete("a", "b", { del: async () => Promise.reject(new Error("EACCES")), onDeletedSelected: () => {}, refresh: hang });
    expect(await quick(failed.catch((e: Error) => e.message))).toBe("EACCES");
  });

  it("실패해도 목록을 다시 받아 삭제 미완료 상태를 반영하고, 오류는 그대로 던진다", async () => {
    const refresh = vi.fn(async () => {});
    const clear = vi.fn();
    await expect(runDelete("a", "a", { del: async () => Promise.reject(new Error("EACCES")), onDeletedSelected: clear, refresh })).rejects.toThrow("EACCES");
    expect(refresh).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();
  });
});
