import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { EvidenceSnippet } from "./types.ts";

/** 근거 파일 조각 요청 실패. status는 HTTP 응답 코드로 그대로 쓴다 */
export class EvidenceError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 413 | 415, message: string) {
    super(message);
  }
}

export interface EvidenceQuery {
  path: string;
  start?: number;
  end?: number;
}

const MAX_BYTES = 1024 * 1024;
const BINARY_SNIFF = 8192;
const CONTEXT = 20;
const HEAD_LINES = 200;
const MAX_HIGHLIGHT = 200;

const RANGE_ERROR = "잘못된 라인 범위";

function positiveInt(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !/^[1-9]\d*$/.test(v)) throw new EvidenceError(400, RANGE_ERROR);
  return Number(v);
}

export function parseEvidenceQuery(query: unknown): EvidenceQuery {
  const q = (query ?? {}) as Record<string, unknown>;
  if (typeof q.path !== "string" || q.path === "" || q.path.includes("\0")) throw new EvidenceError(400, "경로가 필요합니다");
  const start = positiveInt(q.start);
  const end = positiveInt(q.end);
  if (end !== undefined && (start === undefined || end < start)) throw new EvidenceError(400, RANGE_ERROR);
  return { path: q.path, ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) };
}

/** base 안(base 자신 제외)인지. 문자열 접두사 비교는 `/ref`와 `/ref2`를 헷갈리므로 relative로 본다 */
function inside(base: string, p: string): boolean {
  const r = relative(base, p);
  return r !== "" && !r.startsWith("..") && !isAbsolute(r);
}

/** 없는 경로의 가장 가까운 실제 상위 폴더(실경로). 오류 종류(ENOENT·ENOTDIR·EACCES…)와 상관없이 올라간다 */
async function nearestRealAncestor(p: string): Promise<string> {
  for (let cur = dirname(p); ; cur = dirname(cur)) {
    try {
      return await realpath(cur);
    } catch {
      if (dirname(cur) === cur) return cur;
    }
  }
}

/**
 * 참고 폴더 안 파일의 줄 조각을 읽는다. 접근 판정은 실경로로만 한다: 파일이 있으면 realpath(파일),
 * 없으면(어떤 오류든) 가장 가까운 실제 상위 폴더가 realpath(참고 폴더) 안(또는 그 자신)이어야 404, 아니면 403.
 * `../`·밖 절대경로·밖으로 가는 심볼릭 링크 모두 403이고, 밖 파일은 있든 없든 403이라 존재 여부가 응답으로 갈리지 않는다.
 */
export async function readEvidence(referenceDir: string, q: EvidenceQuery): Promise<EvidenceSnippet> {
  let root: string;
  try {
    root = await realpath(referenceDir);
  } catch {
    throw new EvidenceError(404, "참고 폴더가 없습니다");
  }
  const cand = resolve(referenceDir, q.path);
  const outsideError = () => new EvidenceError(403, "참고 폴더 밖 경로입니다");
  let target: string;
  try {
    target = await realpath(cand);
  } catch {
    const anc = await nearestRealAncestor(cand);
    if (anc === root || inside(root, anc)) throw new EvidenceError(404, "파일 없음");
    throw outsideError();
  }
  if (!inside(root, target)) throw outsideError();
  const st = await stat(target);
  if (!st.isFile()) throw new EvidenceError(400, "일반 파일이 아닙니다");
  if (st.size > MAX_BYTES) throw new EvidenceError(413, "파일이 너무 큽니다 (1 MiB 초과)");
  const buf = await readFile(target);
  if (buf.subarray(0, BINARY_SNIFF).includes(0)) throw new EvidenceError(415, "바이너리 파일은 볼 수 없습니다");

  const all = buf.toString("utf8").split(/\r?\n/);
  if (all.at(-1) === "") all.pop();
  const total = all.length;
  const base = { absPath: target, relPath: relative(root, target), totalLines: total };
  if (q.start === undefined || total === 0) {
    return { ...base, from: 1, lines: all.slice(0, HEAD_LINES) };
  }
  const start = Math.min(q.start, total);
  const end = Math.min(q.end ?? start, start + MAX_HIGHLIGHT - 1, total);
  const from = Math.max(1, start - CONTEXT);
  const to = Math.min(total, end + CONTEXT);
  return { ...base, from, lines: all.slice(from - 1, to), start, end };
}
