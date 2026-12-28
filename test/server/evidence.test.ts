import { mkdir, mkdtemp, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EvidenceError, openFlagsFor, parseEvidenceQuery, readEvidence, type EvidenceQuery } from "../../server/evidence.ts";
import type { ReferencePin } from "../../server/types.ts";

// 실제 파일 열기(O_NOFOLLOW_ANY)에 기대는 검사는 macOS에서만. 다른 OS는 기능이 꺼져(501) 아래 "지원 범위"만 돈다
const onMac = process.platform === "darwin";
const describeMac = describe.runIf(onMac);

const pinOf = async (dir: string): Promise<ReferencePin> => {
  const real = await realpath(dir);
  const st = await stat(real);
  return { realPath: real, dev: st.dev, ino: st.ino };
};
/** 세션 시작 때 고정한 것처럼 pin을 같이 넘긴다 */
const read = async (dir: string, q: EvidenceQuery) => readEvidence(dir, q, await pinOf(dir));

let base: string;
let ref: string;
let outside: string;
const lines = (n: number) => Array.from({ length: n }, (_, i) => `L${i + 1}`).join("\n") + "\n";

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "comm-evidence-"));
  ref = join(base, "ref");
  outside = join(base, "outside");
  await mkdir(join(ref, "sub"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(ref, "a.ts"), lines(30));
  await writeFile(join(ref, "long.ts"), lines(300));
  await writeFile(join(ref, "crlf.txt"), "x\r\ny\r\n");
  await writeFile(join(ref, "empty.txt"), "");
  await writeFile(join(ref, "big.txt"), Buffer.alloc(1024 * 1024 + 1, 0x61));
  await writeFile(join(ref, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
  await writeFile(join(outside, "s.txt"), "secret\n");
  await symlink(join(outside, "s.txt"), join(ref, "esc"));
  await symlink(ref, join(base, "link"));
  await symlink(outside, join(ref, "outlink"));
  await symlink(join(outside, "gone.txt"), join(ref, "deadlink")); // 밖 없는 파일을 가리키는 끊어진 링크
  await symlink(join(ref, "gone.ts"), join(ref, "deadinside")); // 안 없는 파일을 가리키는 끊어진 링크
});
afterAll(async () => rm(base, { recursive: true, force: true }));

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof EvidenceError) return e.status;
    throw e;
  }
}

describeMac("readEvidence", () => {
  it("강조 범위 앞뒤 20줄을 돌려준다", async () => {
    const s = await read(ref, { path: "a.ts", start: 25, end: 26 });
    expect(s).toMatchObject({ start: 25, end: 26, from: 5, totalLines: 30, relPath: "a.ts" });
    expect(s.lines).toHaveLength(26);
    expect(s.lines[0]).toBe("L5");
    expect(s.absPath).toBe(await realpath(join(ref, "a.ts")));
  });

  it("라인이 없으면 앞 200줄", async () => {
    const s = await read(ref, { path: "long.ts" });
    expect(s.from).toBe(1);
    expect(s.lines).toHaveLength(200);
    expect(s.start).toBeUndefined();
  });

  it("참고 폴더 안 절대경로도 연다", async () => {
    const s = await read(ref, { path: join(ref, "a.ts"), start: 3 });
    expect(s).toMatchObject({ relPath: "a.ts", start: 3, end: 3 });
  });

  it("참고 폴더가 심볼릭 링크여도 링크·실경로 어느 형태의 절대경로든 연다 (macOS /tmp)", async () => {
    const link = join(base, "link");
    expect((await read(link, { path: join(ref, "a.ts"), start: 1 })).relPath).toBe("a.ts");
    expect((await read(ref, { path: join(link, "a.ts"), start: 1 })).relPath).toBe("a.ts");
  });

  it("인용 라인이 파일 끝을 넘으면 끝 줄로 잘라 보여준다", async () => {
    expect(await read(ref, { path: "a.ts", start: 40 })).toMatchObject({ start: 30, end: 30 });
    expect(await read(ref, { path: "a.ts", start: 1, end: 500 })).toMatchObject({ start: 1, end: 30 });
    expect((await read(ref, { path: "long.ts", start: 1, end: 500 })).end).toBe(200);
  });

  it("CRLF 줄 끝을 떼고, 빈 파일은 0줄", async () => {
    expect(await read(ref, { path: "crlf.txt" })).toMatchObject({ lines: ["x", "y"], totalLines: 2 });
    const e = await read(ref, { path: "empty.txt", start: 3 });
    expect(e).toMatchObject({ totalLines: 0, lines: [] });
    expect(e.start).toBeUndefined();
  });

  it.each([
    ["../ 탈출", () => "../outside/s.txt", 403],
    ["밖 절대경로", () => join(outside, "s.txt"), 403],
    ["밖 절대경로(없는 파일도 존재 여부 안 흘림)", () => join(outside, "nope.txt"), 403],
    ["밖으로 가는 심볼릭 링크", () => "esc", 403],
    // 밖 폴더 링크를 거친 경로: 있는 파일·없는 파일·파일 아래 경로(ENOTDIR) 모두 403 → 밖 존재 여부가 응답으로 안 갈림
    ["밖 폴더 링크 아래 있는 파일", () => "outlink/s.txt", 403],
    ["밖 폴더 링크 아래 없는 파일", () => "outlink/nope.txt", 403],
    ["밖 파일 아래 경로 (ENOTDIR)", () => "outlink/s.txt/x", 403],
    ["밖 절대경로 파일 아래 경로 (ENOTDIR)", () => join(outside, "s.txt", "x"), 403],
    // 밖 파일 링크: 대상이 있으면(esc) 403, 없어도 403이어야 존재 여부가 안 갈린다
    ["밖 없는 파일을 가리키는 끊어진 링크", () => "deadlink", 403],
    ["끊어진 링크 아래 경로", () => "deadlink/x", 403],
    // 해석할 수 없는 링크는 대상 위치와 상관없이 일관되게 403
    ["안을 가리키는 끊어진 링크", () => "deadinside", 403],
    ["없는 파일", () => "없음.ts", 404],
    ["디렉터리", () => "sub", 400],
    ["1 MiB 초과", () => "big.txt", 413],
    ["바이너리", () => "bin.dat", 415],
  ])("거부: %s", async (_n, path, code) => {
    expect(await status(read(ref, { path: path() }))).toBe(code);
  });
});

describeMac("readEvidence 오류 경로", () => {
  it("참고 폴더가 지워지거나 옮겨졌으면 404", async () => {
    const err = await readEvidence(join(base, "moved-away"), { path: "a.ts" }, { realPath: join(base, "moved-away"), dev: 0, ino: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(EvidenceError);
    expect(err).toMatchObject({ status: 404, message: "참고 폴더가 없습니다" });
  });

  it("링크 형태 참고 폴더에서 실경로 형태로 인용한 없는 파일은 403이 아니라 404 (macOS /tmp)", async () => {
    expect(await status(read(join(base, "link"), { path: join(ref, "gone.ts") }))).toBe(404);
    expect(await status(read(ref, { path: join(base, "link", "gone.ts") }))).toBe(404);
  });
});

describeMac("readEvidence 참고 폴더 고정 (세션 시작 때 실경로·dev·ino)", () => {
  it("고정한 폴더 그대로면 읽는다", async () => {
    expect((await readEvidence(ref, { path: "a.ts", start: 1 }, await pinOf(ref))).start).toBe(1);
  });

  it("참고 폴더 경로(링크)가 다른 폴더로 바뀌면 409, 새 대상 내용을 돌려주지 않는다", async () => {
    const work = await mkdtemp(join(tmpdir(), "comm-evpin-"));
    try {
      await writeFile(join(outside, "a.ts"), "SECRET\n");
      const refLink = join(work, "cur");
      await symlink(ref, refLink);
      const pin = await pinOf(refLink);
      await unlink(refLink);
      await symlink(outside, refLink);
      const err = await readEvidence(refLink, { path: "a.ts" }, pin).catch((e) => e);
      expect(err).toBeInstanceOf(EvidenceError);
      expect(err.status).toBe(409);
    } finally {
      await rm(join(outside, "a.ts"), { force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  it("상위 경로(링크)가 바뀌어도 409", async () => {
    const work = await mkdtemp(join(tmpdir(), "comm-evpin-"));
    try {
      await mkdir(join(work, "v1", "proj"), { recursive: true });
      await mkdir(join(work, "v2", "proj"), { recursive: true });
      await writeFile(join(work, "v1", "proj", "a.ts"), "ok\n");
      await writeFile(join(work, "v2", "proj", "a.ts"), "SECRET\n");
      await symlink(join(work, "v1"), join(work, "cur"));
      const dir = join(work, "cur", "proj");
      const pin = await pinOf(dir);
      await unlink(join(work, "cur"));
      await symlink(join(work, "v2"), join(work, "cur"));
      expect(await status(readEvidence(dir, { path: "a.ts" }, pin))).toBe(409);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("같은 경로에 폴더를 지우고 다시 만들면(식별자 바뀜) 409", async () => {
    const work = await mkdtemp(join(tmpdir(), "comm-evpin-"));
    try {
      const dir = join(work, "proj");
      await mkdir(dir);
      await writeFile(join(dir, "a.ts"), "x\n");
      const pin = await pinOf(dir);
      await rm(dir, { recursive: true });
      await mkdir(dir);
      await writeFile(join(dir, "a.ts"), "y\n");
      expect(await status(readEvidence(dir, { path: "a.ts" }, pin))).toBe(409);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe("readEvidence 지원 범위", () => {
  it.runIf(onMac)("고정값(pin)이 없는 옛 세션은 409로 거부한다 (시작 때 폴더를 확인할 수 없음)", async () => {
    const err = await readEvidence(ref, { path: "a.ts" }).catch((e) => e);
    expect(err).toBeInstanceOf(EvidenceError);
    expect(err).toMatchObject({ status: 409, message: "근거 링크 이전에 만든 세션이라 참고 폴더를 확인할 수 없습니다" });
  });

  it("경로 전체 링크 금지를 원자적으로 보장하는 macOS만 지원한다", () => {
    expect(openFlagsFor("darwin")! & 0x20000000).toBe(0x20000000);
    expect(openFlagsFor("linux")).toBeNull();
    expect(openFlagsFor("win32")).toBeNull();
  });

  it("지원하지 않는 OS면 501, 파일을 읽지 않는다", async () => {
    const orig = Object.getOwnPropertyDescriptor(process, "platform")!;
    const pin = await pinOf(ref);
    Object.defineProperty(process, "platform", { ...orig, value: "linux" });
    try {
      const err = await readEvidence(ref, { path: "a.ts" }, pin).catch((e) => e);
      expect(err).toMatchObject({ status: 501, message: "이 OS에서는 근거 파일 보기를 지원하지 않습니다 (macOS 전용)" });
    } finally {
      Object.defineProperty(process, "platform", orig);
    }
  });
});

describe("parseEvidenceQuery", () => {
  it.each([
    [{ path: "" }],
    [{}],
    [{ path: "a", start: "0" }],
    [{ path: "a", start: "x" }],
    [{ path: "a", start: "1.5" }],
    [{ path: "a", end: "3" }],
    [{ path: "a", start: "5", end: "3" }],
    [{ path: "a\0b" }],
  ])("400: %j", (q) => {
    expect(() => parseEvidenceQuery(q)).toThrow(EvidenceError);
    try {
      parseEvidenceQuery(q);
    } catch (e) {
      expect((e as EvidenceError).status).toBe(400);
    }
  });

  it("숫자로 바꿔 돌려준다", () => {
    expect(parseEvidenceQuery({ path: "a", start: "2", end: "4" })).toEqual({ path: "a", start: 2, end: 4 });
    expect(parseEvidenceQuery({ path: "a" })).toEqual({ path: "a" });
  });
});

describeMac("readEvidence 특수 파일", () => {
  it("작성자 없는 FIFO는 열다가 멈추지 않고 400으로 거부한다", async () => {
    const { execFileSync } = await import("node:child_process");
    const { openSync, closeSync, constants } = await import("node:fs");
    const fifo = join(ref, "pipe");
    execFileSync("mkfifo", [fifo]);
    const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 1500));
    const result = await Promise.race([status(read(ref, { path: "pipe" })), timeout]);
    // 멈춘 open을 풀어 준다(작성자로 열었다 닫기) → 실패해도 워커 스레드가 남지 않게
    if (result === "timeout") closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    expect(result).toBe(400);
    expect(await status(read(ref, { path: "a.ts" }))).toBe(200);
  });
});

describeMac("readEvidence 경로 인자 주입 (토론 Yu7BWU7Ciu)", () => {
  it("`-`로 시작하는 경로가 읽기 프로세스의 Node 옵션으로 해석되지 않는다", async () => {
    const dir = await mkdtemp(join(tmpdir(), "comm-evinj-"));
    try {
      const marker = join(dir, "INJECTED");
      const payload = `require("fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`;
      await mkdir(join(dir, "--require=."));
      await writeFile(join(dir, "--require=.", "x.js"), payload);
      await writeFile(join(dir, "x.js"), payload);
      const snip = await read(dir, { path: "--require=./x.js" });
      expect(snip.lines.join("\n")).toContain("writeFileSync");
      await expect(stat(marker)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
