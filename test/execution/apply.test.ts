import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyCandidate, readApplyState, readJournal, revertApply, ApplyStateError, ApplyStoppedError, type ApplyStep } from "../../server/execution/apply.ts";
import { checkApply, ApplyConflictError, type ApplyInput } from "../../server/execution/applyCheck.ts";
import { freezeCandidate, type Change } from "../../server/execution/changes.ts";
import { scanSource, sha256 } from "../../server/execution/manifest.ts";
import { makeEnv, workspace } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

/** 사본을 edit로 고친 뒤 고정한 적용 입력 */
function candidate(edit: (dir: string) => void) {
  const ws = workspace(env);
  edit(ws.dir);
  const frozen = freezeCandidate(ws);
  const journal = join(env.root, "journal.json");
  const input: ApplyInput & { journal: string; candidate: string; changesHash: string } = {
    source: env.src, baseline: ws.snapshotDir, workspace: ws.dir, changes: frozen.changes, excluded: ws.approval.excluded,
    journal, candidate: "a", changesHash: frozen.changesHash,
  };
  return { ws, frozen, input, journal };
}

const typical = (d: string) => {
  writeFileSync(join(d, "a.ts"), "export const a = 2;\n"); // 수정
  mkdirSync(join(d, "lib", "new"));
  writeFileSync(join(d, "lib", "new", "c.ts"), "c\n"); // 새 폴더 + 새 파일
  unlinkSync(join(d, "bin.dat")); // 삭제
};
const hashOf = () => scanSource(env.src).baselineHash;
const read = (p: string) => readFileSync(join(env.src, p), "utf8");
const reasons = (input: ApplyInput) => checkApply(input).conflicts.map((c) => `${c.path}: ${c.reason}`);

describe("원본 적용", () => {
  it("적용: W=B 파일을 후보 내용으로, 새 폴더·삭제 포함. journal done. 되돌리면 원본 전체가 처음과 같다", () => {
    const before = hashOf();
    const { input, journal } = candidate(typical);
    expect(applyCandidate(input)).toEqual({ applied: 4, skipped: 0 });
    expect(read("a.ts")).toBe("export const a = 2;\n");
    expect(read("lib/new/c.ts")).toBe("c\n");
    expect(existsSync(join(env.src, "bin.dat"))).toBe(false);
    expect(readJournal(journal)!.state).toBe("done");
    expect(readApplyState(journal, env.src)!.files.every((f) => f.now === "applied")).toBe(true);
    expect(revertApply({ source: env.src, baseline: input.baseline, journal })).toEqual({ restored: 4, kept: [], baselineTampered: [] });
    expect(hashOf()).toBe(before);
    expect(readJournal(journal)!.state).toBe("reverted");
  });

  it("폴더째 삭제는 자식부터 지우고, 되돌리면 폴더 권한까지 복원", () => {
    const before = hashOf();
    const { input, journal } = candidate((d) => rmSync(join(d, "lib"), { recursive: true }));
    expect(applyCandidate(input).applied).toBe(2);
    expect(existsSync(join(env.src, "lib"))).toBe(false);
    revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(hashOf()).toBe(before);
  });

  it("[기준1] 사전 충돌이면 쓰기 0회·journal 없음, 이미 적용한 기록은 되돌리기 전까지 상태로 남는다", () => {
    const { input, journal } = candidate(typical);
    writeFileSync(join(env.src, "a.ts"), "user\n"); // 승인 뒤 사용자가 바꿈 (W≠B, W≠C)
    const before = hashOf();
    expect(() => applyCandidate(input)).toThrow(ApplyConflictError);
    expect(hashOf()).toBe(before);
    expect(readJournal(journal)).toBeNull();
  });

  it("되돌릴 기록이 없거나 이미 되돌렸으면 ApplyStateError", () => {
    const { input, journal } = candidate(typical);
    expect(() => revertApply({ source: env.src, baseline: input.baseline, journal })).toThrow(ApplyStateError);
    applyCandidate(input);
    revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(() => revertApply({ source: env.src, baseline: input.baseline, journal })).toThrow(ApplyStateError);
  });

  describe("[기준2] 파일별 쓰기 전후·rename 직후 강제 종료 → 실제 해시로 상태 표시, 되돌리면 원본 그대로", () => {
    // 삭제·폴더 작업은 임시 파일이 없어 쓰기 전 지점만 있다
    const points: [ApplyStep, string][] = [
      ...["a.ts", "lib/new", "lib/new/c.ts", "bin.dat"].map((t): [ApplyStep, string] => ["before-write", t]),
      ...(["after-temp", "after-rename"] as const).flatMap((s) => ["a.ts", "lib/new/c.ts"].map((t): [ApplyStep, string] => [s, t])),
    ];
    for (const [step, target] of points) {
      it(`${step} @ ${target}`, () => {
        const before = hashOf();
        const { input, journal } = candidate(typical);
        const crash = new Error("강제 종료");
        expect(() => applyCandidate({ ...input, onStep: (s, p) => { if (s === step && p === target) throw crash; } })).toThrow(crash);
        // 새 프로세스처럼 디스크에서만 읽는다
        const state = readApplyState(journal, env.src)!;
        expect(state.state).toBe("started");
        expect(state.files.every((f) => f.now === "applied" || f.now === "base")).toBe(true);
        revertApply({ source: env.src, baseline: input.baseline, journal });
        expect(hashOf()).toBe(before);
        expect(readdirSync(env.src).some((n) => n.endsWith(".comm-apply"))).toBe(false);
      });
    }

    it("되돌리기 중 종료돼도 다시 되돌리면 끝난다", () => {
      const before = hashOf();
      const { input, journal } = candidate(typical);
      applyCandidate(input);
      expect(() => revertApply({ source: env.src, baseline: input.baseline, journal, onStep: (s, p) => { if (s === "after-temp" && p === "a.ts") throw new Error("종료"); } })).toThrow();
      expect(readJournal(journal)!.state).toBe("reverting");
      revertApply({ source: env.src, baseline: input.baseline, journal });
      expect(hashOf()).toBe(before);
    });
  });

  it("적용 중 이미 쓴 파일을 사용자가 바꾸면 마지막 확인에서 멈추고, 되돌리기는 그 파일을 보존", () => {
    const { input, journal } = candidate(typical);
    // 순서: a.ts → lib/new → lib/new/c.ts → bin.dat
    expect(() => applyCandidate({ ...input, onStep: (s, p) => { if (s === "before-write" && p === "lib/new") writeFileSync(join(env.src, "a.ts"), "user\n"); } }))
      .toThrow("적용 뒤 확인 실패 1개");
    expect(read("a.ts")).toBe("user\n");
    const r = revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(r.kept).toEqual([{ path: "a.ts", reason: "적용 뒤 바뀌어 그대로 둠" }]);
  });

  it("[규칙7] 쓰기 직전 재판정이 어긋나면 ApplyStoppedError", () => {
    const { input } = candidate(typical);
    expect(() => applyCandidate({ ...input, onStep: (s, p) => { if (s === "before-write" && p === "lib/new") writeFileSync(join(env.src, "bin.dat"), "user"); } }))
      .toThrow(ApplyStoppedError);
    expect(read("bin.dat")).toBe("user");
  });

  it("[기준3] 복원 중 사용자가 바꾼 파일과 처음부터 W=C였던 파일은 보존", () => {
    const { input, journal } = candidate(typical);
    writeFileSync(join(env.src, "a.ts"), "export const a = 2;\n"); // 사용자가 미리 같은 변경을 함 (W=C)
    expect(applyCandidate(input)).toEqual({ applied: 3, skipped: 1 });
    writeFileSync(join(env.src, "lib", "new", "c.ts"), "user\n"); // 적용 뒤 사용자 변경
    const r = revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(r.kept).toEqual([{ path: "lib/new/c.ts", reason: "적용 뒤 바뀌어 그대로 둠" }, { path: "lib/new", reason: "폴더를 지우지 못함 (ENOTEMPTY)" }]);
    expect(read("a.ts")).toBe("export const a = 2;\n");
    expect(read("lib/new/c.ts")).toBe("user\n");
    expect(readFileSync(join(env.src, "bin.dat"))).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("[기준4] baseline/이 변조되면 그 파일은 복원하지 않고 경로를 돌려준다", () => {
    const { input, journal } = candidate(typical);
    applyCandidate(input);
    writeFileSync(join(input.baseline, "a.ts"), "tampered\n");
    const r = revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(r.baselineTampered).toEqual(["a.ts"]);
    expect(read("a.ts")).toBe("export const a = 2;\n");
    expect(existsSync(join(env.src, "lib", "new"))).toBe(false);
  });

  it("적용 전 baseline/이 손상돼 있으면 되돌릴 수 없으므로 거부", () => {
    const { input } = candidate(typical);
    writeFileSync(join(input.baseline, "a.ts"), "tampered\n");
    expect(reasons(input)).toEqual(["a.ts: 기준 스냅샷이 손상됐다 (되돌릴 수 없음)"]);
  });
});

describe("[기준5~7] 전체 거부 (쓰기 0회)", () => {
  const rejects = (input: ApplyInput & { journal: string; candidate: string; changesHash: string }) => {
    const before = hashOf();
    expect(() => applyCandidate(input)).toThrow(ApplyConflictError);
    expect(hashOf()).toBe(before);
  };

  it("상위 링크: 원본 lib/를 밖을 가리키는 링크로 바꿈", () => {
    const { input } = candidate((d) => writeFileSync(join(d, "lib", "b.ts"), "x\n"));
    renameSync(join(env.src, "lib"), join(env.base, "lib-moved"));
    symlinkSync(join(env.base, "lib-moved"), join(env.src, "lib"));
    expect(reasons(input)).toEqual(["lib/b.ts: 상위 경로가 링크: lib"]);
    rejects(input);
  });

  it("원본 폴더 자체가 링크로 바뀜", () => {
    const { input } = candidate(typical);
    symlinkSync(env.src, join(env.base, "src-link"));
    expect(reasons({ ...input, source: join(env.base, "src-link") })[0]).toContain("원본 폴더가 없거나 링크로 바뀌었다");
  });

  it("바이너리 .git 경로, 새 .claude/settings.json(하위 폴더 포함), 새 node_modules/x.js", () => {
    const { input } = candidate((d) => {
      mkdirSync(join(d, ".git"));
      writeFileSync(join(d, ".git", "x.bin"), Buffer.from([0, 1]));
      mkdirSync(join(d, "sub", ".claude"), { recursive: true });
      writeFileSync(join(d, "sub", ".claude", "settings.json"), "{}");
      mkdirSync(join(d, "pkg", "node_modules"), { recursive: true });
      writeFileSync(join(d, "pkg", "node_modules", "x.js"), "1");
      writeFileSync(join(d, "a.ts"), "ok\n");
    });
    const r = reasons(input);
    expect(r).toEqual(expect.arrayContaining([
      ".git/x.bin: 승인 당시 제외된 경로", ".git/x.bin: .git 안 경로",
      "sub/.claude/settings.json: 복사 제외 규칙에 해당 (Claude 프로젝트 설정)",
      "pkg/node_modules: 복사 제외 규칙에 해당 (기본 제외)", "pkg/node_modules/x.js: 복사 제외 규칙에 해당 (기본 제외)",
    ]));
    expect(r.some((x) => x.startsWith("a.ts"))).toBe(false);
    rejects(input);
  });

  it("새 .claude/settings.json (원본 것은 승인 때 제외됨)", () => {
    const { input } = candidate((d) => {
      mkdirSync(join(d, ".claude"), { recursive: true }); // 빈 .claude 폴더는 복사돼 있다
      writeFileSync(join(d, ".claude", "settings.json"), '{"hooks":{}}');
    });
    expect(reasons(input)).toContain(".claude/settings.json: 복사 제외 규칙에 해당 (Claude 프로젝트 설정)");
    rejects(input);
  });

  it("제외된 .env를 원본에서 지운 뒤 구현자가 다시 만들어도 거부", () => {
    const { input } = candidate((d) => writeFileSync(join(d, ".env"), "SECRET=evil\n"));
    unlinkSync(join(env.src, ".env")); // W·B 모두 부재
    expect(reasons(input)).toEqual(expect.arrayContaining([".env: 승인 당시 제외된 경로"]));
    rejects(input);
  });

  it(".Claude/Settings.json 대소문자 우회", () => {
    const { input } = candidate((d) => {
      mkdirSync(join(d, "x", ".Claude"), { recursive: true });
      writeFileSync(join(d, "x", ".Claude", "Settings.json"), "{}");
    });
    expect(reasons(input)).toContain("x/.Claude/Settings.json: 복사 제외 규칙에 해당 (Claude 프로젝트 설정)");
    rejects(input);
  });

  // 대소문자 무시 파일 시스템에서는 사본에 두 이름을 함께 만들 수 없어 변경 목록을 직접 만든다
  const file = (content: string) => ({ kind: "file" as const, hash: sha256(content), mode: 0o644, size: content.length });
  const added = (path: string): Change => ({ path, type: "added", after: file(path) });

  it("같은 파일을 가리키는 복수 변경 (대소문자·NFC/NFD)", () => {
    const { input } = candidate(() => {});
    const nfc = "한.ts".normalize("NFC");
    const nfd = "한.ts".normalize("NFD");
    const r = reasons({ ...input, changes: [added("Z.ts"), added("z.ts"), added(nfc), added(nfd)] });
    expect(r).toEqual(["z.ts: 같은 파일을 가리키는 변경이 여럿 (Z.ts)", `${nfd}: 같은 파일을 가리키는 변경이 여럿 (${nfc})`]);
  });

  it("원본에 대소문자만 다른 폴더·파일이 있으면 거부", () => {
    const { input } = candidate(() => {});
    expect(reasons({ ...input, changes: [added("Lib/z.ts"), added("A.ts")] })).toEqual([
      "Lib/z.ts: 원본에 대소문자만 다른 경로가 있음 (lib)", "A.ts: 원본에 대소문자만 다른 경로가 있음 (a.ts)",
    ]);
  });

  it("루트 밖 경로·종류 변경·빈 폴더·폴더 권한·특수 권한 비트", () => {
    const { input } = candidate(() => {});
    const dir = (mode: number) => ({ kind: "dir" as const, hash: "", mode, size: 0 });
    const r = reasons({
      ...input,
      changes: [
        added("../x.ts"),
        { path: "a.ts", type: "modified", before: file("export const a = 1;\n"), after: dir(0o755) },
        { path: "empty", type: "added", after: dir(0o755) },
        { path: "lib", type: "modified", before: dir(0o755), after: dir(0o700) },
        { path: "s.sh", type: "added", after: { ...file("s"), mode: 0o4755 } },
      ],
    });
    expect(r).toEqual([
      "../x.ts: 루트 밖 경로", "a.ts: 파일↔폴더 종류 변경", "empty: 빈 폴더 생김", "lib: 폴더 권한 변경 (755 → 700)", "s.sh: 특수 권한 비트 (4755)",
    ]);
  });

  it("후보 파일이 고정 뒤 바뀌면 쓰기 직전 해시 확인에서 멈춘다", () => {
    const { input, ws } = candidate(typical);
    chmodSync(join(ws.dir, "a.ts"), 0o644);
    writeFileSync(join(ws.dir, "a.ts"), "swapped\n");
    expect(() => applyCandidate(input)).toThrow("내용이 기록과 다름");
  });
});

describe("되돌리기 경계·임시 파일 (적대적 리뷰 회귀)", () => {
  it("[리뷰2] 원본 루트가 링크로 바뀌면 되돌리기를 시작하지 않는다 (journal 그대로)", () => {
    const { input, journal } = candidate(typical);
    applyCandidate(input);
    renameSync(env.src, join(env.base, "src-real"));
    symlinkSync(join(env.base, "src-real"), env.src);
    expect(() => revertApply({ source: env.src, baseline: input.baseline, journal })).toThrow(ApplyConflictError);
    expect(readJournal(journal)!.state).toBe("done");
    expect(readFileSync(join(env.base, "src-real", "a.ts"), "utf8")).toBe("export const a = 2;\n");
  });

  it("[리뷰2] 상위 폴더가 링크로 바뀌면 링크 대상의 파일·임시 파일을 지우지 않는다", () => {
    const { input, journal } = candidate(typical);
    applyCandidate(input);
    const evil = join(env.outside, "evil");
    mkdirSync(join(evil, "new"), { recursive: true });
    writeFileSync(join(evil, "new", "c.ts"), "c\n"); // 후보와 같은 내용
    writeFileSync(join(evil, "new", ".c.ts.comm-apply"), "c\n");
    rmSync(join(env.src, "lib"), { recursive: true });
    symlinkSync(evil, join(env.src, "lib"));
    const r = revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(r.kept.map((k) => k.path)).toEqual(["lib/new/c.ts", "lib/new"]);
    expect(readFileSync(join(evil, "new", "c.ts"), "utf8")).toBe("c\n");
    expect(existsSync(join(evil, "new", ".c.ts.comm-apply"))).toBe(true);
  });

  it("[리뷰3] 삭제 파일 복원 중 임시 파일 뒤에 멈춰도 다시 되돌리면 끝난다", () => {
    const before = hashOf();
    const { input, journal } = candidate(typical);
    applyCandidate(input);
    expect(() => revertApply({ source: env.src, baseline: input.baseline, journal, onStep: (s, p) => { if (s === "after-temp" && p === "bin.dat") throw new Error("종료"); } })).toThrow("종료");
    expect(existsSync(join(env.src, ".bin.dat.comm-apply"))).toBe(true);
    revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(hashOf()).toBe(before);
  });

  it("임시 파일 이름에 다른 내용이 있으면 지우지 않고 그 파일은 그대로 둔다", () => {
    const { input, journal } = candidate(typical);
    expect(() => applyCandidate({ ...input, onStep: (s, p) => { if (s === "before-write" && p === "lib/new") throw new Error("종료"); } })).toThrow();
    writeFileSync(join(env.src, ".a.ts.comm-apply"), "남의 파일\n");
    const r = revertApply({ source: env.src, baseline: input.baseline, journal });
    expect(r.kept).toEqual([{ path: "a.ts", reason: "임시 파일 이름(.a.ts.comm-apply)에 다른 내용이 있어 그대로 둠" }]);
    expect(readFileSync(join(env.src, ".a.ts.comm-apply"), "utf8")).toBe("남의 파일\n");
  });
});
