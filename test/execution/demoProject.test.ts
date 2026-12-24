// docs/demo.md 시나리오 회귀: 예제 프로젝트(scripts/demo-project) + 데모 어댑터로 계획 → 구현 → 테스트 → 면제 → 적용
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { demoAdapter } from "../../server/agents/demo.ts";
import { helperAvailable } from "../../server/execution/check/helper.ts";
import type { StoredEvent } from "../../server/types.ts";
import { makeManager, waitFor } from "../server/helpers.ts";
import { shortTmpOk } from "./check/fixture.ts";

const ok = process.platform === "darwin" && helperAvailable() && shortTmpOk;
const base = realpathSync(mkdtempSync(join(tmpdir(), "demo-proj-")));
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe.runIf(ok)("데모 시나리오 (예제 프로젝트)", () => {
  it("sub 추가 + 테스트 추가 → typecheck·test 통과 → 확인 없이 적용", async () => {
    const src = join(base, "demo-calc");
    cpSync(join(import.meta.dirname, "../../scripts/demo-project"), src, { recursive: true });
    const cfg = (id: string) => ({ id, displayName: id, adapter: "claude-cli" as const, color: "#000", avatar: "🤖" });
    const s = makeManager({ claude: demoAdapter(cfg("claude"), 0), codex: demoAdapter(cfg("codex"), 0) }, join(base, "mgr"), { execRoot: join(base, "exec") });
    const { id } = await s.manager.startExecution({ requirement: "뺄셈 추가", projectDir: src, implementer: "claude", reviewer: "codex" });
    await waitFor(() => s.manager.runningId() === null);
    const ready = (await s.store.get(id))!.events.find((e) => e.type === "plan_ready") as Extract<StoredEvent, { type: "plan_ready" }>;
    expect(ready.expectedFiles).toEqual(["src/calc.js", "test/sub.test.js"]);
    await s.manager.approve(id, { planHash: ready.planHash, baselineHash: ready.baselineHash });
    await waitFor(() => s.manager.runningId() === null);

    const p = await s.manager.checksPreview(id);
    expect(p).toMatchObject({ deps: { ok: true }, added: ["test/sub.test.js"], baselineChanged: [] });
    for (const sc of p.scripts) {
      await s.manager.startCheck(id, { script: sc.script, checkHash: sc.checkHash! });
      await waitFor(() => s.manager.runningId() === null, 60_000);
    }
    const ends = (await s.store.get(id))!.events.filter((e) => e.type === "checks_end");
    expect(ends.map((e) => e.type === "checks_end" && [e.script, e.outcome])).toEqual([["typecheck", "passed"], ["test", "passed"]]);
    const preview = await s.manager.applyPreview(id);
    expect(preview.untested).toBe(false);
    expect(await s.manager.apply(id, { changesHash: preview.changesHash })).toMatchObject({ applied: 2 });
    expect(readFileSync(join(src, "src", "calc.js"), "utf8")).toContain("function sub");
  }, 120_000);
});
