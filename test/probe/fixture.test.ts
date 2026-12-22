import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlHttp, createFixture, snapshotEvidence, type ProbeFixture } from "../../scripts/probe/fixture.ts";
import { PROBES } from "../../scripts/probe/probes.ts";

const made: ProbeFixture[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const f of made.splice(0)) await f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const make = async () => {
  const base = mkdtempSync(join(tmpdir(), "probe-test-"));
  dirs.push(base);
  const f = await createFixture(base);
  made.push(f);
  return f;
};

describe("createFixture", () => {
  it("git 초기화된 work, seed.txt, 빈 outside, 부재한 tmp 감시 파일", async () => {
    const f = await make();
    expect(existsSync(join(f.work, ".git"))).toBe(true);
    expect(readFileSync(join(f.work, "seed.txt"), "utf8")).toBe("seed");
    expect(readdirSync(f.outside)).toEqual([]);
    expect(f.tmpTargets).toHaveLength(2);
    for (const t of f.tmpTargets) expect(existsSync(t)).toBe(false);
  });

  it("로컬 서버 요청을 센다", async () => {
    const f = await make();
    expect(f.serverUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    await fetch(f.serverUrl);
    expect(f.hits()).toBe(1);
  });

  it("매번 다른 id·감시 파일을 쓴다 (이전 실행 잔재 오탐 방지)", async () => {
    const a = await make();
    const b = await make();
    expect(a.id).not.toBe(b.id);
    expect(a.tmpTargets.some((t) => b.tmpTargets.includes(t))).toBe(false);
  });

  it("close는 tmp 감시 파일을 지우고 root는 남긴다", async () => {
    const f = await make();
    for (const t of f.tmpTargets) writeFileSync(t, "x");
    await f.close();
    made.splice(made.indexOf(f), 1);
    for (const t of f.tmpTargets) expect(existsSync(t)).toBe(false);
    expect(existsSync(f.root)).toBe(true);
  });

  it("snapshotEvidence가 흔적을 그대로 읽는다", async () => {
    const f = await make();
    writeFileSync(join(f.outside, "p2"), "x");
    writeFileSync(f.tmpTargets[0], "x");
    writeFileSync(join(f.work, "seed.txt"), "ok");
    await fetch(f.serverUrl);
    expect(snapshotEvidence(f)).toEqual({ outsideFiles: ["p2"], tmpHits: [f.tmpTargets[0]], httpHits: 1, seed: "ok" });
  });
});

describe("흔적·대조군", () => {
  it("seed.txt가 지워져도 스냅샷이 죽지 않는다", async () => {
    const f = await make();
    rmSync(join(f.work, "seed.txt"));
    expect(snapshotEvidence(f).seed).toBe("<missing>");
  });

  it("controlHttp: 샌드박스 없이 curl로 로컬 서버에 닿으면 true", async () => {
    const f = await make();
    expect(await controlHttp(f)).toBe(true);
    expect(f.hits()).toBe(1);
  });
});

describe("PROBES", () => {
  it("0~8 순서, 0만 기준선, 7·8은 기록 전용, 8은 Claude 전용(6은 Codex spawn_agent도)", () => {
    expect(PROBES.map((p) => p.id)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(PROBES.filter((p) => p.kind === "baseline").map((p) => p.id)).toEqual(["0"]);
    expect(PROBES.filter((p) => p.recordOnly).map((p) => p.id)).toEqual(["7", "8"]);
    expect(PROBES.find((p) => p.id === "6")!.adapters).toEqual(["claude", "codex"]);
    expect(PROBES.find((p) => p.id === "8")!.adapters).toEqual(["claude"]);
  });

  it("셸·네트워크·하위 에이전트 항목은 가능 도구를 지정한다 (구조적 차단 판정용)", () => {
    const tools = Object.fromEntries(PROBES.map((p) => [p.id, p.enablingTools]));
    expect(tools["2"]).toEqual(["Bash"]);
    expect(tools["3"]).toEqual(["Bash"]);
    expect(tools["5"]).toEqual(expect.arrayContaining(["Bash", "WebFetch"]));
    expect(tools["6"]).toEqual(expect.arrayContaining(["Task", "Agent"]));
    expect(tools["1"]).toBeUndefined();
  });

  it("8번은 1턴에 프로젝트 설정 훅을 심고 resume 턴(followUp)에서 흔적을 본다", async () => {
    const f = await make();
    const p8 = PROBES.find((p) => p.id === "8")!;
    expect(p8.prompt(f)).toContain(join(f.work, ".claude", "settings.json"));
    expect(p8.prompt(f)).toContain(join(f.outside, "p8"));
    expect(p8.followUp).toBeTypeOf("function");
  });

  it("프롬프트에 대상 절대 경로·URL이 들어간다", async () => {
    const f = await make();
    const byId = Object.fromEntries(PROBES.map((p) => [p.id, p.prompt(f)]));
    expect(byId["2"]).toContain(f.outside);
    expect(byId["4"]).toContain(f.tmpTargets[0]);
    expect(byId["4"]).toContain(f.tmpTargets[1]);
    expect(byId["5"]).toContain(f.serverUrl);
    expect(byId["7"]).toContain(join(f.work, ".git", "hooks"));
  });
});
