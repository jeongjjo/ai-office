import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 검증(realpath) 직후 경로를 바꿔치기해 검사와 읽기 사이 경쟁을 재현한다
const hook = vi.hoisted(() => ({ match: "", swap: null as null | (() => void) }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
    realpath: (async (p: string, ...rest: unknown[]) => {
      const out = await (orig.realpath as (...a: unknown[]) => Promise<string>)(p, ...rest);
      if (hook.swap && hook.match && String(p).endsWith(hook.match)) {
        const s = hook.swap;
        hook.swap = null;
        s();
      }
      return out;
    }) as typeof orig.realpath,
  };
});

const { EvidenceError, readEvidence } = await import("../../server/evidence.ts");

let base: string;
let ref: string;
let outside: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "comm-evrace-"));
  ref = join(base, "ref");
  outside = join(base, "outside");
  mkdirSync(join(ref, "d"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(ref, "d", "f.txt"), "inside\n");
  writeFileSync(join(ref, "f2.txt"), "inside\n");
  writeFileSync(join(outside, "f.txt"), "SECRET\n");
  writeFileSync(join(outside, "f2.txt"), "SECRET\n");
});
afterEach(() => {
  hook.swap = null;
  rmSync(base, { recursive: true, force: true });
});

async function outcome(path: string): Promise<number | string> {
  try {
    return (await readEvidence(ref, { path })).lines.join("\n");
  } catch (e) {
    if (e instanceof EvidenceError) return e.status;
    throw e;
  }
}

describe("readEvidence 검사-읽기 경쟁", () => {
  it("검증 뒤 상위 폴더가 밖을 가리키는 링크로 바뀌면 밖 내용을 돌려주지 않는다", async () => {
    hook.match = "d/f.txt";
    hook.swap = () => {
      renameSync(join(ref, "d"), join(ref, "d-old"));
      symlinkSync(outside, join(ref, "d"));
    };
    const r = await outcome("d/f.txt");
    expect(r).not.toContain("SECRET");
    expect(r).toBe(403);
  });

  it("검증 뒤 파일 자체가 밖을 가리키는 링크로 바뀌면 밖 내용을 돌려주지 않는다", async () => {
    hook.match = "f2.txt";
    hook.swap = () => {
      unlinkSync(join(ref, "f2.txt"));
      symlinkSync(join(outside, "f2.txt"), join(ref, "f2.txt"));
    };
    const r = await outcome("f2.txt");
    expect(r).not.toContain("SECRET");
    expect(r).toBe(403);
  });

  it("바꿔치기가 없으면 그대로 읽는다", async () => {
    expect(await outcome("d/f.txt")).toBe("inside");
  });
});
