// changes.patch를 실제 git으로 적용해 사본과 같아지는지 확인한다 (제품 코드는 git을 쓰지 않는다)
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freezeCandidate } from "../../server/execution/changes.ts";
import { scanTree, WORKSPACE_MARKER } from "../../server/execution/manifest.ts";
import { makeEnv, workspace } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

function put(dir: string, path: string, body: string | Buffer, mode = 0o644) {
  const abs = join(dir, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body);
  chmodSync(abs, mode);
}

function git(cwd: string, ...args: string[]) {
  // 사용자 설정·바깥 저장소의 영향을 받지 않게 한다
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  execFileSync("git", args, { cwd, stdio: "pipe", env: { ...clean, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
}

/** 파일 경로·내용 해시·실행 비트 (git이 다루는 범위) */
const tree = (dir: string, ignore: string[]) =>
  scanTree(dir)
    .filter((e) => e.kind === "file" && e.path !== WORKSPACE_MARKER && !e.path.startsWith(".git/") && !ignore.includes(e.path))
    .map((e) => [e.path, e.hash, (e.mode & 0o100) !== 0]);

/** 원본 준비 → 사본 수정 → 고정 → 기준 스냅샷의 복제본에 git apply → 사본과 비교 */
function roundTrip(setup: (src: string) => void, edit: (dir: string) => void, opts: { ignore?: string[]; target?: (dir: string) => void } = {}) {
  setup(env.src);
  const ws = workspace(env);
  edit(ws.dir);
  const f = freezeCandidate(ws);
  const target = join(env.base, "target");
  cpSync(ws.snapshotDir, target, { recursive: true });
  opts.target?.(target);
  git(target, "init", "-q");
  const patchFile = join(env.base, "changes.patch");
  writeFileSync(patchFile, f.patch);
  git(target, "apply", "--check", patchFile);
  git(target, "apply", patchFile);
  expect(tree(target, opts.ignore ?? [])).toEqual(tree(ws.dir, opts.ignore ?? []));
  expect(f.patch.endsWith("\n")).toBe(true);
  return f;
}

const none = () => {};
const MARK = "\\ No newline at end of file";
const numbered = Array.from({ length: 40 }, (_, i) => `l${i}`);
const body = (lines: string[]) => lines.join("\n") + "\n";
const editedNumbered = body(numbered.map((l, i) => (i === 3 || i === 30 ? `${l} 수정` : l)));

describe("changes.patch를 git apply로 적용", () => {
  it("수정: 떨어진 hunk 2개", () => {
    const f = roundTrip((s) => put(s, "n.txt", body(numbered)), (d) => put(d, "n.txt", editedNumbered));
    expect(f.patch.match(/^@@ /gm)).toHaveLength(2);
    expect(f.patchSkipped).toEqual([]);
  });

  it("새 폴더 안 추가·삭제", () => {
    const f = roundTrip(none, (d) => {
      put(d, "new/deep/x.ts", "x\ny\n");
      unlinkSync(join(d, "a.ts"));
      rmSync(join(d, "lib"), { recursive: true });
    });
    expect(f.patch).toContain("new file mode 100644\n--- /dev/null\n+++ b/new/deep/x.ts\n");
    expect(f.patch).toContain("deleted file mode 100644\n--- a/a.ts\n+++ /dev/null\n");
    expect(f.patchSkipped).toEqual([]); // 안에 변경이 있는 폴더는 따로 알리지 않는다
  });

  it("빈 파일 추가·삭제, 빈 파일에 내용 추가", () => {
    roundTrip(
      (s) => (put(s, "gone.txt", ""), put(s, "fill.txt", "")),
      (d) => (unlinkSync(join(d, "gone.txt")), put(d, "empty.txt", ""), put(d, "fill.txt", "x\n")),
    );
  });

  it("빈 문맥줄로 끝나는 hunk (corrupt patch 회귀)", () => {
    const f = roundTrip((s) => put(s, "blank.txt", "x\ny\n\n"), (d) => put(d, "blank.txt", "X\ny\n\n"));
    expect(f.patch.endsWith("\n \n")).toBe(true);
  });

  it.each([
    ["전만 없음", "x\ny", "x\ny\n", 1],
    ["후만 없음", "x\ny\n", "x\ny", 1],
    ["후만 없음 + 줄 추가", "x\ny\n", "x\ny\nz", 1],
    ["전만 없음 + 줄 추가", "x\ny", "x\ny\nz\n", 1],
    ["둘 다 없음, 마지막 줄 변경", "x\ny", "x\nz", 2],
    ["둘 다 없음, 마지막 줄은 문맥", "x\ny", "z\ny", 1],
  ])("끝 줄바꿈: %s", (_name, before, after, marks) => {
    const f = roundTrip((s) => put(s, "eol.txt", before), (d) => put(d, "eol.txt", after));
    expect(f.patch.split(MARK)).toHaveLength(marks + 1);
    expect(f.diff).toContain(MARK); // 화면에서도 구분된다
  });

  it("끝 줄바꿈 없는 파일 추가·삭제", () => {
    roundTrip((s) => put(s, "old.txt", "a\nb"), (d) => (unlinkSync(join(d, "old.txt")), put(d, "new.txt", "c\nd")));
  });

  it("모드: 내용 없이 변경, 내용과 함께 변경, 실행 파일 추가", () => {
    const f = roundTrip(
      (s) => (put(s, "run.sh", "echo 1\n"), put(s, "sp ace.sh", "echo 1\n"), put(s, "off.sh", "echo 1\n", 0o755)),
      (d) => (chmodSync(join(d, "run.sh"), 0o755), chmodSync(join(d, "sp ace.sh"), 0o755), put(d, "off.sh", "echo 2\n", 0o644), put(d, "tool.sh", "echo 3\n", 0o755)),
    );
    expect(f.patch).toContain("diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\ndiff --git ");
    expect(f.patch).toContain("old mode 100755\nnew mode 100644\n--- a/off.sh");
    expect(f.patch).toContain("new file mode 100755");
    expect(f.files.find((x) => x.path === "run.sh")!.diff).toBe("=== run.sh\n모드 644 → 755"); // 화면 표시는 그대로
    expect(f.patchSkipped).toEqual([]);
  });

  it("특수한 경로(공백·한글·따옴표·역슬래시·탭)와 CRLF", () => {
    const names = ["sp ace.txt", "한글 문서.txt", 'quo"te.txt', "back\\slash.txt", "t\tab.txt"];
    const f = roundTrip(
      (s) => [...names, "crlf.txt"].forEach((n) => put(s, n, "a\r\nb\r\n")),
      (d) => {
        for (const n of [...names, "crlf.txt"]) put(d, n, "a\r\nc\r\n");
        for (const n of names) put(d, `new/${n}`, "n\n");
      },
    );
    expect(f.patch).toContain('"a/t\\011ab.txt"');
    expect(f.patch).toContain("--- a/한글 문서.txt\t\n");
  });

  it("여러 종류를 한 patch로", () => {
    roundTrip(
      (s) => (put(s, "n.txt", body(numbered)), put(s, "run.sh", "echo\n"), put(s, "eol.txt", "x\ny"), put(s, "z.txt", "x\ny\n\n")),
      (d) => {
        put(d, "n.txt", editedNumbered);
        chmodSync(join(d, "run.sh"), 0o755);
        put(d, "eol.txt", "x\ny\n");
        put(d, "new/x.ts", "x");
        unlinkSync(join(d, "lib", "b.ts"));
        put(d, "z.txt", "X\ny\n\n");
      },
    );
  });
});

describe("patch에서 뺀 항목은 patchSkipped로 알리고 나머지는 적용된다", () => {
  const edit = (d: string) => put(d, "a.ts", "export const a = 2;\n");

  it("바이너리·크기 초과·빈 폴더", () => {
    const f = roundTrip(
      (s) => put(s, "img.bin", Buffer.from([0, 1])),
      (d) => {
        edit(d);
        put(d, "img.bin", Buffer.from([0, 2]), 0o755);
        put(d, "big.txt", "x".repeat(1024 * 1024 + 1));
        mkdirSync(join(d, "empty"));
      },
      { ignore: ["img.bin", "big.txt"] },
    );
    expect(f.patchSkipped).toEqual([
      { path: "big.txt", reason: expect.stringContaining("파일이 큼") },
      { path: "empty", reason: "빈 폴더 생김" },
      { path: "img.bin", reason: expect.stringContaining("바이너리") },
    ]);
  });

  it("파일↔폴더 종류 변경은 하위 변경까지 뺀다", () => {
    const paths = ["d2f", "d2f/x.ts", "f2d", "f2d/y.ts"];
    const f = roundTrip(
      (s) => (put(s, "f2d", "f\n"), put(s, "d2f/x.ts", "x\n")),
      (d) => {
        edit(d);
        unlinkSync(join(d, "f2d"));
        put(d, "f2d/y.ts", "y\n");
        rmSync(join(d, "d2f"), { recursive: true });
        put(d, "d2f", "d\n");
      },
      { ignore: paths },
    );
    expect(f.patchSkipped.map((s) => s.path)).toEqual(paths);
  });

  it("원본의 복사 제외 파일·링크와 겹치는 추가, .git 안 경로", () => {
    const f = roundTrip(
      none,
      (d) => {
        edit(d);
        put(d, ".env", "NEW=1\n");
        put(d, "out-link/x.ts", "x\n"); // 원본의 out-link는 링크
        put(d, ".git/new", "x\n");
        put(d, "node_modules/y/index.js", "2\n"); // 원본에 폴더만 있으면 겹치지 않는다
      },
      { ignore: [".env", "out-link/x.ts"], target: (t) => put(t, ".env", "SECRET=1\n") }, // 실제 프로젝트에는 .env가 있다
    );
    expect(f.patchSkipped.map((s) => s.path)).toEqual([".env", ".git/new", "out-link/x.ts"]);
  });

  it("git이 표현할 수 없는 권한은 알리고 내용 변경은 넣는다", () => {
    const f = roundTrip(
      (s) => (put(s, "p.txt", "1\n"), put(s, "only.txt", "1\n")),
      (d) => (put(d, "p.txt", "2\n", 0o600), chmodSync(join(d, "only.txt"), 0o600), chmodSync(join(d, "lib"), 0o700)),
    );
    expect(f.patchSkipped.map((s) => s.path)).toEqual(["lib", "only.txt", "p.txt"]);
    expect(f.patchSkipped[2]!.reason).toContain("644 → 600");
    expect(f.patch).not.toContain("only.txt");
  });

  it("변경이 없으면 빈 patch", () => {
    expect(freezeCandidate(workspace(env))).toMatchObject({ patch: "", patchSkipped: [] });
  });
});
