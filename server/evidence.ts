import { constants } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { EvidenceSnippet, ReferencePin } from "./types.ts";

/** 근거 파일 조각 요청 실패. status는 HTTP 응답 코드로 그대로 쓴다 */
export class EvidenceError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 501, message: string) {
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

/**
 * 근거 파일을 열 플래그. 지원하지 않는 OS는 null(→ 501): 경로 전체 링크 금지를 원자적으로 보장할 수단이 없으면
 * 검증 뒤 상위 폴더를 링크로 바꾸는 경쟁("밖으로 바꿔 열기 → 재검증 직전 원복 → 직후 다시 밖으로")을 못 막는다.
 * - macOS O_NOFOLLOW_ANY(0x20000000, macOS 11+): 경로의 어느 구성요소든 링크면 ELOOP. Node 상수에 없어 값으로 넘긴다.
 *   O_NOFOLLOW와 같이 주면 EINVAL(실측)이라 이것만 쓴다.
 * - Linux는 openat2(RESOLVE_NO_SYMLINKS)가 필요한데 Node에 없다.
 * - O_NONBLOCK: 작성자 없는 FIFO를 열다 멈추면 libuv 공유 스레드가 묶여 서버 파일 I/O 전체가 멈춘다. 일반 파일엔 영향 없음.
 */
export function openFlagsFor(platform: NodeJS.Platform): number | null {
  return platform === "darwin" ? constants.O_RDONLY | constants.O_NONBLOCK | 0x20000000 : null;
}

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

/**
 * 없는 경로의 판정 기준: 가장 깊은 "있는" 구성요소(lstat 성공)의 실경로. 그 구성요소가 끊어진 링크라 해석이
 * 안 되면 null(→ 403). 링크를 건너뛰고 위로 올라가면 밖 파일을 가리키는 링크가 대상 유무에 따라 403/404로 갈린다.
 */
async function deepestExistingReal(p: string): Promise<string | null> {
  for (let cur = p; ; cur = dirname(cur)) {
    try {
      await lstat(cur);
    } catch {
      if (dirname(cur) === cur) return null;
      continue;
    }
    try {
      return await realpath(cur);
    } catch {
      return null;
    }
  }
}

/**
 * 참고 폴더가 세션 시작 때 고정한 폴더(실경로·dev·ino)와 같은지. 경로나 상위 링크가 다른 폴더를 가리키게 바뀌었거나
 * 같은 경로에 다시 만들었으면 409.
 * 남는 틈: 검사와 open 사이에 참고 폴더의 상위 폴더 안에서 실제 폴더를 rename으로 바꾸는 경우(참고 폴더 밖 쓰기 권한 필요).
 */
async function checkPin(root: string, pin: ReferencePin): Promise<void> {
  const st = await stat(root).catch(() => null);
  if (root !== pin.realPath || !st || st.dev !== pin.dev || st.ino !== pin.ino) {
    throw new EvidenceError(409, "참고 폴더가 세션 시작 때와 다릅니다 (옮겨졌거나 바뀜)");
  }
}

/** 최대 max+1바이트까지 읽는다(그 사이 파일이 커져도 상한을 지킴). max를 넘으면 null */
async function readBounded(fh: FileHandle, max: number): Promise<Buffer | null> {
  const buf = Buffer.alloc(max + 1);
  let off = 0;
  for (;;) {
    const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
    if (bytesRead === 0) break;
    off += bytesRead;
    if (off > max) return null;
  }
  return buf.subarray(0, off);
}

/**
 * 참고 폴더 안 파일의 줄 조각을 읽는다. 접근 판정은 실경로로만 한다: 파일이 있으면 realpath(파일),
 * 없으면 가장 깊은 있는 구성요소의 실경로가 realpath(참고 폴더) 안(또는 그 자신)이어야 404, 아니면 403(끊어진 링크도 403).
 * 밖 파일은 있든 없든 403이라 존재 여부가 응답으로 갈리지 않는다.
 * 검사와 읽기 사이 경쟁: 실경로를 openFlagsFor(경로 전체 링크 금지)로 연 뒤, 경로를 다시 해석해 여전히 안이고 연 파일과 같은 파일(dev·ino)인지
 * 확인하고, 크기·종류 검사와 읽기는 그 핸들로만 한다 → 검증 뒤 파일·상위 폴더를 밖 링크로 바꿔도 밖 내용을 못 읽는다.
 */
export async function readEvidence(referenceDir: string, q: EvidenceQuery, pin?: ReferencePin): Promise<EvidenceSnippet> {
  const flags = openFlagsFor(process.platform);
  if (flags === null) throw new EvidenceError(501, "이 OS에서는 근거 파일 보기를 지원하지 않습니다 (macOS 전용)");
  // 고정값 없는 옛 세션: 시작 때 어떤 폴더였는지 알 수 없어, 지금 경로가 가리키는 폴더를 믿으면 범위가 바뀔 수 있다
  if (!pin) throw new EvidenceError(409, "근거 링크 이전에 만든 세션이라 참고 폴더를 확인할 수 없습니다");
  let root: string;
  try {
    root = await realpath(referenceDir);
  } catch {
    throw new EvidenceError(404, "참고 폴더가 없습니다");
  }
  await checkPin(root, pin);
  const cand = resolve(referenceDir, q.path);
  const outsideError = () => new EvidenceError(403, "참고 폴더 밖 경로입니다");
  let target: string;
  try {
    target = await realpath(cand);
  } catch {
    const real = await deepestExistingReal(cand);
    if (real !== null && (real === root || inside(root, real))) throw new EvidenceError(404, "파일 없음");
    throw outsideError();
  }
  if (!inside(root, target)) throw outsideError();

  let fh: FileHandle;
  try {
    fh = await open(target, flags);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new EvidenceError(404, "파일 없음");
    throw outsideError(); // ELOOP(검증 뒤 링크로 바뀜)·권한 오류
  }
  let buf: Buffer | null;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new EvidenceError(400, "일반 파일이 아닙니다");
    if (st.size > MAX_BYTES) throw new EvidenceError(413, "파일이 너무 큽니다 (1 MiB 초과)");
    // 연 뒤 다시 확인: 경로가 여전히 안이고, 그 경로의 파일이 연 파일과 같아야 한다
    let again: string;
    try {
      again = await realpath(cand);
    } catch {
      throw outsideError();
    }
    if (!inside(root, again)) throw outsideError();
    const now = await stat(again).catch(() => null);
    if (!now || now.dev !== st.dev || now.ino !== st.ino) throw outsideError();
    await checkPin(root, pin); // 연 뒤 한 번 더: 그 사이 참고 폴더가 바뀌었으면 거부
    buf = await readBounded(fh, MAX_BYTES);
  } finally {
    await fh.close();
  }
  if (!buf) throw new EvidenceError(413, "파일이 너무 큽니다 (1 MiB 초과)");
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
