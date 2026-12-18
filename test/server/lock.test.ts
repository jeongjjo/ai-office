import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, LockedError, lockPort } from "../../server/lock.ts";

const dir = () => mkdtempSync(join(tmpdir(), "lock-"));
const child = fileURLToPath(new URL("../helpers/lock-child.ts", import.meta.url));

function runChild(d: string): Promise<string> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", child, d], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.on("close", () => resolve(out.trim()));
  });
}

describe("acquireLock (저장소 단일 실행, OS 보장)", () => {
  it("같은 저장소는 같은 포트, 다른 저장소는 대체로 다른 포트 (40000~49999)", () => {
    expect(lockPort("/a/data")).toBe(lockPort("/a/data"));
    expect(lockPort("/a/data")).not.toBe(lockPort("/b/data"));
    expect(lockPort("/a/data")).toBeGreaterThanOrEqual(40000);
    expect(lockPort("/a/data")).toBeLessThan(50000);
  });

  it("잡혀 있으면 LockedError, release 후에는 다시 잡힌다", async () => {
    const d = dir();
    const release = await acquireLock(d);
    await expect(acquireLock(d)).rejects.toBeInstanceOf(LockedError);
    await release();
    const again = await acquireLock(d);
    await again();
  });

  it("별도 프로세스 4개가 동시에 시작해도 정확히 하나만 잠금을 얻는다", async () => {
    const d = dir();
    const results = await Promise.all([1, 2, 3, 4].map(() => runChild(d)));
    expect(results.filter((r) => r === "acquired")).toHaveLength(1);
    expect(results.filter((r) => r === "locked:LockedError")).toHaveLength(3);
  }, 20000);

  it("잠금을 쥔 프로세스가 죽으면(정리 없이) OS가 풀어 줘 다음 서버가 잡는다", async () => {
    const d = dir();
    const p = spawn(process.execPath, ["--import", "tsx", child, d], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((r) => p.stdout.once("data", () => r()));
    p.kill("SIGKILL");
    await new Promise((r) => p.on("close", r));
    const release = await acquireLock(d);
    await release();
  }, 20000);
});
