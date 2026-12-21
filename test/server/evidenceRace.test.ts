import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// realpath·stat 호출 앞뒤에 경로 바꿔치기를 끼워 검사와 읽기 사이 경쟁을 재현한다
// (realpath는 match로 끝나는 경로, stat은 statMatch와 같은 경로일 때 호출마다 steps를 하나씩 소비)
type Step = { before?: () => void; after?: () => void };
const hook = vi.hoisted(() => ({
  match: "",
  steps: [] as { before?: () => void; after?: () => void }[],
  statMatch: "",
  statSteps: [] as { before?: () => void; after?: () => void }[],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
    realpath: (async (p: string, ...rest: unknown[]) => {
      const step = hook.match && String(p).endsWith(hook.match) ? hook.steps.shift() : undefined;
      step?.before?.();
      const out = await (orig.realpath as (...a: unknown[]) => Promise<string>)(p, ...rest);
      step?.after?.();
      return out;
    }) as typeof orig.realpath,
    stat: (async (p: string, ...rest: unknown[]) => {
      const step = hook.statMatch && String(p) === hook.statMatch ? hook.statSteps.shift() : undefined;
      step?.before?.();
      const out = await (orig.stat as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
      step?.after?.();
      return out;
    }) as typeof orig.stat,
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
  hook.steps = [];
  hook.statSteps = [];
  hook.statMatch = "";
  rmSync(base, { recursive: true, force: true });
});

/** ref/d(실제 폴더)를 d-real로 옮기고 그 자리에 밖 폴더 링크를 둔다 */
function toOutside() {
  renameSync(join(ref, "d"), join(ref, "d-real"));
  symlinkSync(outside, join(ref, "d"));
}
/** 링크를 지우고 실제 폴더를 d로 되돌린다 → realpath가 다시 ref/d/f.txt(링크 없는 경로)를 돌려준다 */
function toInside() {
  unlinkSync(join(ref, "d"));
  renameSync(join(ref, "d-real"), join(ref, "d"));
}

// 경쟁 재현용 realpath mock을 타지 않게 원본 fs(동기)로 pin을 구한다
async function pinRef() {
  const realPath = realpathSync(ref);
  const st = statSync(realPath);
  return { realPath, dev: st.dev, ino: st.ino };
}

async function outcome(path: string, pin?: Awaited<ReturnType<typeof pinRef>>): Promise<number | string> {
  try {
    return (await readEvidence(ref, { path }, pin ?? (await pinRef()))).lines.join("\n");
  } catch (e) {
    if (e instanceof EvidenceError) return e.status;
    throw e;
  }
}

// 실제 파일 열기(O_NOFOLLOW_ANY·cwd 핸들)에 기대므로 macOS에서만 (다른 OS는 501로 기능이 꺼짐)
describe.runIf(process.platform === "darwin")("readEvidence 검사-읽기 경쟁", () => {
  it("검증 뒤 상위 폴더가 밖을 가리키는 링크로 바뀌면 밖 내용을 돌려주지 않는다", async () => {
    hook.match = "d/f.txt";
    hook.steps = [{ after: () => toOutside() }];
    const r = await outcome("d/f.txt");
    expect(r).not.toContain("SECRET");
    expect(r).toBe(403);
  });

  it("검증 뒤 파일 자체가 밖을 가리키는 링크로 바뀌면 밖 내용을 돌려주지 않는다", async () => {
    hook.match = "f2.txt";
    hook.steps = [{
      after: () => {
        unlinkSync(join(ref, "f2.txt"));
        symlinkSync(join(outside, "f2.txt"), join(ref, "f2.txt"));
      },
    }];
    const r = await outcome("f2.txt");
    expect(r).not.toContain("SECRET");
    expect(r).toBe(403);
  });

  it("밖 링크로 연 뒤 재검증 전에 되돌리고 그 직후 다시 바꿔도 밖 내용을 돌려주지 않는다", async () => {
    hook.match = "d/f.txt";
    // 1차 검증 뒤 밖으로 → (열기) → 2차 realpath 직전 원상복구 → 2차 realpath 직후 다시 밖으로
    hook.steps = [{ after: () => toOutside() }, { before: () => toInside(), after: () => toOutside() }];
    const r = await outcome("d/f.txt");
    expect(r).not.toContain("SECRET");
    expect(r).toBe(403);
  });

  it("참고 폴더 자체를 다른 실제 폴더로 바꿨다가 마지막 확인 직전에 되돌려도 밖 내용을 돌려주지 않는다", async () => {
    const evil = join(base, "evil");
    mkdirSync(join(evil, "d"), { recursive: true });
    writeFileSync(join(evil, "d", "f.txt"), "SECRET\n");
    const pin = await pinRef();
    hook.match = "d/f.txt";
    // 검증(realpath) 직후 참고 폴더를 evil로 교체 → 열기 → 참고 폴더 stat 두 번째(마지막 확인) 직전 원복
    hook.steps = [{ after: () => { renameSync(ref, join(base, "ref-orig")); renameSync(evil, ref); } }];
    hook.statMatch = pin.realPath;
    hook.statSteps = [{}, { before: () => { renameSync(ref, evil); renameSync(join(base, "ref-orig"), ref); } }];
    const r = await outcome("d/f.txt", pin);
    expect(r).not.toContain("SECRET");
    expect(r).toBe(409);
  });

  it("바꿔치기가 없으면 그대로 읽는다", async () => {
    expect(await outcome("d/f.txt")).toBe("inside");
  });
});
