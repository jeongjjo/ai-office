import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { runCli } from "../../server/agents/runCli.ts";

const helper = fileURLToPath(new URL("../helpers/echo-jsonl.mjs", import.meta.url));

describe("runCli", () => {
  it("final 없이 프로세스가 끝나면 종료 코드와 stderr를 담은 error를 낸다", async () => {
    const evs = [];
    for await (const e of runCli(process.execPath, [helper, "stderr"], { cwd: process.cwd(), signal: new AbortController().signal }, () => [])) evs.push(e);
    expect(evs).toHaveLength(1);
    expect(evs[0].type).toBe("error");
    expect(evs[0].type === "error" && evs[0].message).toContain("boom happened");
  });

  it("final 이후 이벤트는 버린다", async () => {
    const evs = [];
    const map = (l: any) => (l.a ? [{ type: "final" as const, text: "끝" }] : [{ type: "text_delta" as const, text: "늦음" }]);
    for await (const e of runCli(process.execPath, [helper, "split"], { cwd: process.cwd(), signal: new AbortController().signal }, map)) evs.push(e);
    expect(evs).toEqual([{ type: "final", text: "끝" }]);
  });

  it("stdin으로 argv 한도(macOS 1MB)를 넘는 프롬프트도 전달한다", async () => {
    const big = "가".repeat(1_200_000); // UTF-8 3.6MB
    const evs = [];
    const map = (l: any) => [{ type: "final" as const, text: String(l.stdin?.length ?? -1) }];
    for await (const e of runCli(process.execPath, [helper, "stdin"], { cwd: process.cwd(), signal: new AbortController().signal, stdin: big }, map)) evs.push(e);
    expect(evs).toEqual([{ type: "final", text: String(big.length) }]);
  });
});
