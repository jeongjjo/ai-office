/** 발언 속 인라인 코드가 가리키는 근거 파일 (모양만 본다. 실제 존재·참고 폴더 안 여부는 서버가 클릭 때 판정) */
export interface EvidenceRef {
  path: string;
  start?: number;
  end?: number;
}

const FORM = /^([\p{L}\p{N}_.@+~/-]+?)(?::([1-9]\d*)(?:-([1-9]\d*))?)?$/u;

// 슬래시 없는 경로는 이 확장자일 때만 파일로 본다 → `e.topic`·`store.finish` 같은 속성 접근을 링크로 만들지 않는다
const SLASHLESS_EXTS = new Set(
  "ts tsx js jsx mjs cjs json md mdx css scss html py java kt go rs rb sh yml yaml toml xml sql txt env lock gradle properties c h cpp swift vue svelte".split(" "),
);

export function parseEvidenceRef(code: string): EvidenceRef | null {
  const m = FORM.exec(code);
  if (!m) return null;
  const [, path, s, e] = m;
  if (path.endsWith("/")) return null;
  if (!path.includes("/")) {
    const dot = path.lastIndexOf(".");
    if (dot < 0 || !SLASHLESS_EXTS.has(path.slice(dot + 1).toLowerCase())) return null;
  }
  const start = s === undefined ? undefined : Number(s);
  const end = e === undefined ? undefined : Number(e);
  if (start !== undefined && end !== undefined && end < start) return null;
  return { path, ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) };
}
