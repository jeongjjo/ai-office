import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, LockedError } from "../../server/lock.ts";

const dir = () => mkdtempSync(join(tmpdir(), "lock-"));

describe("acquireLock (저장소 단일 실행)", () => {
  it("잠금 파일에 내 pid를 쓰고, release하면 지운다", async () => {
    const d = dir();
    const release = await acquireLock(d);
    expect(readFileSync(join(d, ".server.lock"), "utf8").trim()).toBe(String(process.pid));
    await release();
    expect(existsSync(join(d, ".server.lock"))).toBe(false);
  });

  it("살아 있는 다른 프로세스가 잡고 있으면 LockedError (중단 세션 정리 전에 막힌다)", async () => {
    const d = dir();
    writeFileSync(join(d, ".server.lock"), String(process.ppid));
    const err = await acquireLock(d).catch((e) => e);
    expect(err).toBeInstanceOf(LockedError);
    expect(err.pid).toBe(process.ppid);
    expect(readFileSync(join(d, ".server.lock"), "utf8")).toBe(String(process.ppid));
  });

  it("죽은 프로세스의 잠금(비정상 종료 잔재)은 넘겨받는다", async () => {
    const d = dir();
    writeFileSync(join(d, ".server.lock"), "999999");
    const release = await acquireLock(d);
    expect(readFileSync(join(d, ".server.lock"), "utf8").trim()).toBe(String(process.pid));
    await release();
  });

  it("폴더가 없으면 만든다", async () => {
    const d = join(dir(), "a", "b");
    const release = await acquireLock(d);
    expect(existsSync(join(d, ".server.lock"))).toBe(true);
    await release();
  });
});
