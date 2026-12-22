import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvePlan, planHashOf, type Approval } from "../../server/execution/approval.ts";
import { scanSource } from "../../server/execution/manifest.ts";
import { prepareWorkspace } from "../../server/execution/workspace.ts";

export const PLAN = "# 계획\n- 목표: a.ts 수정\n";

/** 원본(제외 대상 포함)·외부 저장 루트·원본 밖 폴더를 임시 폴더에 만든다 */
export function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "comm-exec-")));
  const src = join(base, "src");
  const root = join(base, "store");
  const outside = join(base, "outside");
  for (const d of [src, outside, join(src, "lib"), join(src, ".git"), join(src, ".claude"), join(src, "node_modules", "x")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(src, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(src, "lib", "b.ts"), "export const b = 2;\n");
  writeFileSync(join(src, "bin.dat"), Buffer.from([1, 2, 3, 4]));
  writeFileSync(join(src, ".env"), "SECRET=1\n");
  writeFileSync(join(src, ".git", "config"), "[core]\n");
  writeFileSync(join(src, ".git", "index"), "IDX1");
  writeFileSync(join(src, ".claude", "settings.json"), "{}");
  writeFileSync(join(src, ".claude", "settings.local.json"), "{}");
  writeFileSync(join(src, "node_modules", "x", "index.js"), "1");
  writeFileSync(join(outside, "secret.txt"), "outside");
  symlinkSync(join(outside, "secret.txt"), join(src, "out-link"));
  return { base, src, root, outside, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

export function approve(src: string): Approval {
  const scan = scanSource(src);
  return approvePlan({ source: src, plan: PLAN, shownPlanHash: planHashOf(PLAN), shownBaselineHash: scan.baselineHash, planScan: scan.integrityEntries });
}

export function workspace(env: ReturnType<typeof makeEnv>, candidate = "a") {
  return prepareWorkspace(approve(env.src), PLAN, env.root, candidate);
}
