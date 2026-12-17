import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("onRawLine은 매핑 전 원본 JSONL 줄을 모두 받는다 (final 이후 줄 포함)", async () => {
    const raw: unknown[] = [];
    const map = (l: any) => (l.a ? [{ type: "final" as const, text: "끝" }] : []);
    for await (const _ of runCli(process.execPath, [helper, "split"], { cwd: process.cwd(), signal: new AbortController().signal, onRawLine: (l) => raw.push(l) }, map));
    expect(raw.length).toBeGreaterThanOrEqual(2);
    expect(raw[0]).toMatchObject({ a: expect.anything() });
  });

  it("stdin으로 argv 한도(macOS 1MB)를 넘는 프롬프트도 전달한다", async () => {
    const big = "가".repeat(1_200_000); // UTF-8 3.6MB
    const evs = [];
    const map = (l: any) => [{ type: "final" as const, text: String(l.stdin?.length ?? -1) }];
    for await (const e of runCli(process.execPath, [helper, "stdin"], { cwd: process.cwd(), signal: new AbortController().signal, stdin: big }, map)) evs.push(e);
    expect(evs).toEqual([{ type: "final", text: String(big.length) }]);
  });

  const finalOnA = (l: any) => (l.a ? [{ type: "final" as const, text: "끝" }] : []);

  it("final 후 CLI가 정리 작업을 마치고 스스로 종료할 때까지 기다린다 (SIGTERM으로 끊지 않음)", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "runcli-")), "saved");
    const evs = [];
    for await (const e of runCli(process.execPath, [helper, "final-slow-exit", marker], { cwd: process.cwd(), signal: new AbortController().signal }, finalOnA)) {
      evs.push(e);
      if (e.type === "final") break; // 오케스트레이터처럼 final을 받으면 바로 멈춘다
    }
    expect(evs).toEqual([{ type: "final", text: "끝" }]);
    expect(existsSync(marker)).toBe(true);
  });

  it("final 후 종료하지 않는 CLI는 유예 시간 뒤 강제 종료하고 final을 돌려준다", async () => {
    const started = Date.now();
    const evs = [];
    for await (const e of runCli(process.execPath, [helper, "linger"], { cwd: process.cwd(), signal: new AbortController().signal, exitGraceMs: 200 }, finalOnA)) evs.push(e);
    expect(evs).toEqual([{ type: "final", text: "끝" }]);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
