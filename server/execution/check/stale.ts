/**
 * 재시작 정리 (P3 PR2a): 감시자까지 죽어 남은 테스트 실행의 자손을 정리하고 사본·tmp를 지운다.
 * PR2b가 서버 시작 순서(잠금·기존 정리 뒤, listen 전)에 연결하고, 미종료 runId를 interrupted로 닫는다. deletePending 세션 id는 skipIds로 넘긴다.
 * 정리에 실패한 폴더는 남긴다(자동 반복 삭제 없음): 테스트 실행만 막을지는 호출자가 결과로 정한다.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECK_MARKER, removeCheckRun, type CheckMarker } from "./copy.ts";
import { ensureHelper, reapOnce } from "./helper.ts";

export type StaleResult = { id: string; runId: string; cleaned: boolean; reason?: string };

const dirsIn = (d: string) => { try { return readdirSync(d).filter((n) => lstatSync(join(d, n)).isDirectory()); } catch { return []; } };

export async function reapStaleChecks(root: string, opts: { skipIds?: ReadonlySet<string> } = {}): Promise<StaleResult[]> {
  const base = join(root, "checks");
  const out: StaleResult[] = [];
  let bin: string | undefined, binError: string | undefined;
  for (const id of dirsIn(base)) {
    for (const runId of dirsIn(join(base, id))) {
      const runDir = join(base, id, runId);
      if (opts.skipIds?.has(id)) { out.push({ id, runId, cleaned: false, reason: "삭제 대기 세션" }); continue; }
      let m: Partial<CheckMarker> = {};
      try { m = JSON.parse(readFileSync(join(runDir, CHECK_MARKER), "utf8")); } catch { /* 아래에서 거부 */ }
      if (m.id !== id || m.runId !== runId) { out.push({ id, runId, cleaned: false, reason: "소유 표시 없음" }); continue; }
      // home이 없으면 테스트가 시작되기 전에 멈춘 사본이다(정리할 자손 없음)
      if (existsSync(join(runDir, "home"))) {
        if (!bin && !binError) { try { bin = ensureHelper(root); } catch (e) { binError = (e as Error).message; } }
        if (!bin) { out.push({ id, runId, cleaned: false, reason: `도우미: ${binError}` }); continue; }
        const r = await reapOnce(bin, join(runDir, "home", ".reap-probe"), join(runDir, ".reap-sibling"));
        if (!r.ok) { out.push({ id, runId, cleaned: false, reason: `자손 정리 실패 (종료 ${r.code})` }); continue; }
      }
      try {
        removeCheckRun(root, id, runId);
        out.push({ id, runId, cleaned: true });
      } catch (e) {
        out.push({ id, runId, cleaned: false, reason: (e as Error).message });
      }
    }
  }
  return out;
}
