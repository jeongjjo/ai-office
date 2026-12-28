import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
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
const execFileAsync = promisify(execFile);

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
 * 빠른 실패용이다. 경쟁(검사 뒤 폴더 교체)은 readPinned의 자식 프로세스가 cwd 핸들로 다시 확인해 막는다.
 */
const PIN_MISMATCH = () => new EvidenceError(409, "참고 폴더가 세션 시작 때와 다릅니다 (옮겨졌거나 바뀜)");

async function checkPin(root: string, pin: ReferencePin): Promise<void> {
  const st = await stat(root).catch(() => null);
  if (root !== pin.realPath || !st || st.dev !== pin.dev || st.ino !== pin.ino) throw PIN_MISMATCH();
}

/**
 * 파일 읽기는 자식 프로세스가 한다: cwd를 고정한 참고 폴더로 두고 띄우면 cwd는 그 시점 폴더(inode)를 가리키는
 * 디렉터리 핸들이 된다(뒤에 경로를 다른 폴더로 바꿔도 안 따라감, 실측). 자식은 ① cwd의 dev·ino가 pin과 같은지 확인하고
 * ② 그 핸들 기준 상대경로를 경로 전체 링크 금지로 연다 → openat(dirfd, rel, O_NOFOLLOW_ANY)과 같은 보장.
 * Node엔 openat이 없고, macOS는 /dev/fd/N/rel로 디렉터리 fd를 따라갈 수 없다(실측). 같은 프로세스 chdir은 전역이라 못 쓴다.
 * 인자 앞 `--` 필수: `-e` 뒤 인자도 Node 옵션으로 해석돼, `--require=./x.js` 같은 파일 경로가 참고 폴더 코드를 실행했다(실측).
 * 종료 코드: 0 = stdout이 파일 내용, 10 pin 불일치, 11 없음, 12 링크·권한(밖), 14 일반 파일 아님, 15 너무 큼.
 */
const READER = `
const fs = require("fs");
const [rel, dev, ino, flags, max] = process.argv.slice(1);
const cwd = fs.statSync(".");
if (String(cwd.dev) !== dev || String(cwd.ino) !== ino) process.exit(10);
let fd;
try { fd = fs.openSync(rel, Number(flags)); } catch (e) { process.exit(e.code === "ENOENT" ? 11 : 12); }
const st = fs.fstatSync(fd);
if (!st.isFile()) process.exit(14);
const cap = Number(max);
if (st.size > cap) process.exit(15);
const buf = Buffer.alloc(cap + 1);
let off = 0;
for (;;) { const n = fs.readSync(fd, buf, off, buf.length - off, off); if (n === 0) break; off += n; if (off > cap) process.exit(15); }
process.stdout.write(buf.subarray(0, off));
`;
const READ_TIMEOUT_MS = 5000;

async function readPinned(pin: ReferencePin, rel: string, flags: number): Promise<Buffer> {
  try {
    const { stdout } = await execFileAsync(process.execPath, ["-e", READER, "--", rel, String(pin.dev), String(pin.ino), String(flags), String(MAX_BYTES)], {
      cwd: pin.realPath, env: {}, encoding: "buffer", maxBuffer: MAX_BYTES + 1, timeout: READ_TIMEOUT_MS,
    });
    return stdout;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (code === 10 || code === "ENOENT") throw PIN_MISMATCH(); // ENOENT = cwd(참고 폴더)가 사라짐
    if (code === 11) throw new EvidenceError(404, "파일 없음");
    if (code === 12) throw new EvidenceError(403, "참고 폴더 밖 경로입니다");
    if (code === 14) throw new EvidenceError(400, "일반 파일이 아닙니다");
    if (code === 15) throw new EvidenceError(413, "파일이 너무 큽니다 (1 MiB 초과)");
    throw e;
  }
}

/**
 * 참고 폴더 안 파일의 줄 조각을 읽는다. 접근 판정은 실경로로만 한다: 파일이 있으면 realpath(파일),
 * 없으면 가장 깊은 있는 구성요소의 실경로가 realpath(참고 폴더) 안(또는 그 자신)이어야 404, 아니면 403(끊어진 링크도 403).
 * 밖 파일은 있든 없든 403이라 존재 여부가 응답으로 갈리지 않는다.
 * 검사와 읽기 사이 경쟁: 읽기는 readPinned(고정 폴더 핸들 기준 + 경로 전체 링크 금지)로만 한다.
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

  // 경로 판정은 위에서 끝났고, 실제 읽기는 고정한 폴더 핸들 기준으로 (검증 뒤 폴더·상위·파일을 바꿔도 밖을 못 읽음)
  const buf = await readPinned(pin, relative(root, target), flags);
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
