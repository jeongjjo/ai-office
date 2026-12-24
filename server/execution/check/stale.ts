/**
 * 재시작 정리 (P3 PR2a): 감시자까지 죽어 남은 테스트 실행의 자손을 정리하고 사본·tmp를 지운다.
 * PR2b가 서버 시작 순서(잠금·기존 정리 뒤, listen 전)에 연결하고, 미종료 runId를 interrupted로 닫는다. deletePending 세션 id는 skipIds로 넘긴다.
 * 정리에 실패한 폴더는 남긴다(자동 반복 삭제 없음): 테스트 실행만 막을지는 호출자가 결과로 정한다.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CHECK_MARKER, removeCheckRun, type CheckMarker } from "./copy.ts";
import { ensureHelper, reapOnce } from "./helper.ts";

export type StaleResult = { id: string; runId: string; cleaned: boolean; reason?: string };

/** 하위 폴더 이름. 목록 실패는 삼키지 않고 결과에 실패로 남긴다(빈 결과 = 정리 완료로 오인). 없는 최상위만 빈 목록 */
function dirsIn(d: string, out: StaleResult[], id?: string): string[] {
  try {
    return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (e) {
    if (id === undefined && (e as NodeJS.ErrnoException).code === "ENOENT") return [];
    out.push({ id: id ?? "", runId: "", cleaned: false, reason: `목록 실패: ${(e as Error).message}` });
    return [];
  }
}

export async function reapStaleChecks(root: string, opts: { skipIds?: ReadonlySet<string> } = {}): Promise<StaleResult[]> {
  const base = join(root, "checks");
  const out: StaleResult[] = [];
  let bin: string | undefined, binError: string | undefined;
  for (const id of dirsIn(base, out)) {
    for (const runId of dirsIn(join(base, id), out, id)) {
      if (opts.skipIds?.has(id)) { out.push({ id, runId, cleaned: false, reason: "삭제 대기 세션" }); continue; }
      out.push(await reapCheckRun(root, id, runId, () => {
        if (!bin && !binError) { try { bin = ensureHelper(root); } catch (e) { binError = (e as Error).message; } }
        return bin ?? new Error(binError);
      }));
    }
  }
  return out;
}

/**
 * runDir 하나: 소유 표시 확인 → home 복구 → 도우미 reap → 사본·tmp 삭제. 중지 재시도(SessionManager)도 같은 순서를 쓴다.
 * helper: 도우미 경로(실패면 Error). 여러 runDir에서 한 번만 빌드하려고 지연 호출로 받는다
 */
export async function reapCheckRun(root: string, id: string, runId: string, helper: () => string | Error = () => { try { return ensureHelper(root); } catch (e) { return e as Error; } }): Promise<StaleResult> {
  const runDir = join(root, "checks", id, runId);
  let m: Partial<CheckMarker> = {};
  try { m = JSON.parse(readFileSync(join(runDir, CHECK_MARKER), "utf8")); } catch { /* 아래에서 거부 */ }
  if (m.id !== id || m.runId !== runId) return { id, runId, cleaned: false, reason: "소유 표시 없음" };
  // home은 테스트가 지우거나 링크로 바꿀 수 있다(프로필이 쓰기 허용, 실측): 있음 여부로 "시작 전"을 판정하지 않고 항상 reap한다.
  // 탐침 판정은 경로 기준이라, 진짜 폴더로 다시 만들면 그 경로 권한을 받은 자손이 그대로 잡힌다
  const home = join(runDir, "home");
  try {
    if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) { rmSync(home, { force: true }); mkdirSync(home, { mode: 0o700 }); }
  } catch (e) { return { id, runId, cleaned: false, reason: `home 복구 실패: ${(e as Error).message}` }; }
  const bin = helper();
  if (bin instanceof Error) return { id, runId, cleaned: false, reason: `도우미: ${bin.message}` };
  const r = await reapOnce(bin, join(home, ".reap-probe"), join(runDir, ".reap-sibling"));
  if (!r.ok) return { id, runId, cleaned: false, reason: `자손 정리 실패 (종료 ${r.code})` };
  try {
    removeCheckRun(root, id, runId);
    return { id, runId, cleaned: true };
  } catch (e) {
    return { id, runId, cleaned: false, reason: (e as Error).message };
  }
}
