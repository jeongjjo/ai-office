import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMM_REPO, executionPaths, resolveStorageRoot, StorageRootError } from "../../server/execution/storage.ts";
import { makeEnv } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

describe("resolveStorageRoot", () => {
  const reject = (root: string) => expect(() => resolveStorageRoot({ root }, env.src)).toThrow(StorageRootError);

  it("원본과 동일·상위·하위면 거부", () => {
    reject(env.src);
    reject(env.base);
    reject(join(env.src, "lib"));
    reject(join(env.src, "없음", "깊이")); // 없는 하위 경로도 가장 가까운 조상으로 판정
  });

  it("링크로 원본 안을 가리키면 거부 (없는 경로 + 링크 조상 포함)", () => {
    symlinkSync(join(env.src, "lib"), join(env.base, "to-lib"));
    reject(join(env.base, "to-lib"));
    reject(join(env.base, "to-lib", "새폴더", "x"));
    symlinkSync(env.base, join(env.outside, "to-base")); // 원본 상위를 가리키는 링크
    reject(join(env.outside, "to-base"));
  });

  it("끊어진 링크는 대상을 몰라 거부", () => {
    symlinkSync(join(env.base, "아직없음"), join(env.base, "dangling"));
    reject(join(env.base, "dangling", "x"));
  });

  it("/ref와 /ref2는 겹치지 않는다", () => {
    const ref = join(env.base, "ref");
    mkdirSync(ref);
    expect(resolveStorageRoot({ root: join(env.base, "ref2") }, ref)).toBe(join(env.base, "ref2"));
    expect(resolveStorageRoot({ root: env.root }, env.src)).toBe(env.root);
  });

  it("comm 저장소 안이면 거부", () => {
    expect(() => resolveStorageRoot({ root: join(COMM_REPO, "exec") }, env.src)).toThrow(/comm 저장소/);
    const fakeComm = join(env.base, "comm");
    mkdirSync(fakeComm);
    expect(() => resolveStorageRoot({ root: join(fakeComm, "data", "x"), commRepo: fakeComm }, env.src)).toThrow(/comm 저장소/);
  });
});

// 미룬 minor M6: 대소문자만 다른 경로로 줘도 디스크 표기로 (프로필 subpath·within이 어긋나지 않게)
describe.runIf(process.platform === "darwin")("저장 루트 표기 정규화", () => {
  it("대소문자 다른 입력 → 디스크 표기", () => {
    const real = join(env.base, "ExecRoot"); mkdirSync(real);
    expect(resolveStorageRoot({ root: join(env.base, "execroot") }, env.src)).toBe(real);
  });
});

describe("executionPaths", () => {
  it("실행·후보 이름에 경로 문자를 받지 않는다", () => {
    expect(() => executionPaths(env.root, "../x")).toThrow(StorageRootError);
    expect(() => executionPaths(env.root, "ok").workspace("a/b")).toThrow(StorageRootError);
    expect(executionPaths(env.root, "id1").workspace("a")).toBe(join(env.root, "workspaces", "id1", "a"));
  });
});
