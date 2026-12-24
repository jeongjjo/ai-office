/** 로그 쓰기 실패(디스크 부족·I/O 오류) 주입: 서버가 죽지 않고 unavailable + 정리 완료 */
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (orig) => {
  const fs = await orig<typeof import("node:fs")>();
  const writeSync = ((...a: Parameters<typeof fs.writeSync>) => {
    if (fail.on) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return (fs.writeSync as (...x: unknown[]) => number)(...a);
  }) as typeof fs.writeSync;
  return { ...fs, default: { ...fs, writeSync }, writeSync };
});

const { helperAvailable } = await import("../../../server/execution/check/helper.ts");
const { runCheck } = await import("../../../server/execution/check/run.ts");
const { alive, checkCopy, darwin, makeRoot, shortTmpOk } = await import("./fixture.ts");

describe.runIf(darwin && helperAvailable() && shortTmpOk)("runCheck 로그 쓰기 실패", () => {
  it("예외가 새지 않고 unavailable, 자손 정리", async () => {
    const root = makeRoot();
    const copy = await checkCopy(root, "lf", { test: `node -e "require('fs').writeFileSync('o.pid',String(process.pid));setInterval(()=>console.log('x'),20)"` });
    const uncaught: unknown[] = [];
    const on = (e: unknown) => { uncaught.push(e); };
    process.on("uncaughtException", on);
    const { existsSync, readFileSync } = await import("node:fs");
    const pidFile = join(copy.copy, "o.pid");
    try {
      const p = runCheck({ copy, root, logPath: join(root, "lf.log"), limits: { timeoutMs: 20_000, outputBytes: 1 << 20 } });
      for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise((res) => setTimeout(res, 25));
      fail.on = true; // 스크립트가 돈 뒤부터 쓰기 실패
      const r = await p;
      expect(r.outcome).toBe("unavailable");
      expect(r.detail).toContain("ENOSPC");
      expect(r.cleanup.ok).toBe(true);
      expect(uncaught).toEqual([]);
    } finally {
      fail.on = false;
      process.off("uncaughtException", on);
    }
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  }, 60_000);
});
