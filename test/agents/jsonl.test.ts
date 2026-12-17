import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { spawnJsonl } from "../../server/agents/jsonl.ts";

const helper = fileURLToPath(new URL("../helpers/echo-jsonl.mjs", import.meta.url));
const run = (mode: string, signal = new AbortController().signal, stdin?: string) =>
  spawnJsonl(process.execPath, [helper, mode], { cwd: process.cwd(), signal, stdin });

async function collect(it: AsyncIterable<unknown>) {
  const out: unknown[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("spawnJsonl", () => {
  it("청크 경계에서 잘린 줄을 이어붙이고 JSON 아닌 줄은 건너뛴다", async () => {
    const { lines, done } = run("split");
    expect(await collect(lines)).toEqual([{ a: 1 }, { b: "x\ny" }]);
    expect((await done).exitCode).toBe(0);
  });

  it("abort 시 프로세스를 종료하고 aborted=true", async () => {
    const ac = new AbortController();
    const { lines, done } = run("forever", ac.signal);
    setTimeout(() => ac.abort(), 50);
    await collect(lines);
    expect((await done).aborted).toBe(true);
  });

  it("stderr를 수집한다", async () => {
    const { lines, done } = run("stderr");
    await collect(lines);
    const r = await done;
    expect(r.stderr).toContain("boom happened");
    expect(r.exitCode).toBe(3);
  });

  it("stdin 옵션을 전달한다", async () => {
    const { lines } = run("stdin", undefined, "안녕 \"따옴표\"\n개행");
    expect(await collect(lines)).toEqual([{ stdin: "안녕 \"따옴표\"\n개행" }]);
  });

  it("소비자가 중간에 멈추면 자식 프로세스를 종료한다", async () => {
    const { lines, done } = run("linger");
    for await (const _ of lines) break;
    const r = await Promise.race([done, new Promise((res) => setTimeout(() => res("hang"), 2000))]);
    expect(r).not.toBe("hang");
  });

  it("abort 시 stdout을 물고 있는 손자 프로세스까지 종료해 스트림이 끝난다", async () => {
    const ac = new AbortController();
    const { lines } = run("grandchild", ac.signal);
    setTimeout(() => ac.abort(), 300);
    const finished = (async () => {
      for await (const _ of lines);
      return "ended";
    })();
    const r = await Promise.race([finished, new Promise((res) => setTimeout(() => res("hang"), 2500))]);
    expect(r).toBe("ended");
  });
});
