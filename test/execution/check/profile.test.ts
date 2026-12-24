import { describe, expect, it } from "vitest";
import { checkProfile, profile } from "../../../server/execution/check/profile.ts";

describe("profile", () => {
  const p = { copy: "/c", home: "/h", tmp: "/t", realHome: "/u", nodePrefix: "/n" };
  it("denyDefault는 바탕만 바꾸고 제한 규칙은 그대로, extra는 바탕 바로 뒤", () => {
    const allow = profile(p), deny = profile({ ...p, denyDefault: true, extra: "(allow lsopen)" });
    expect(allow).toContain("(allow default)");
    expect(deny).not.toContain("(allow default)");
    expect(deny).toMatch(/\(deny default\)\n\(allow [^)]*network-bind[^)]*\)\n\(allow lsopen\)\n/);
    expect(deny.split("\n").slice(4)).toEqual(allow.split("\n").slice(2));
  });
});

describe("checkProfile", () => {
  it("(deny default) 바탕 + localhost 전체 차단, 공백 경로는 따옴표로", () => {
    const s = checkProfile({ copy: "/a b/copy", home: "/a b/home", tmp: "/private/tmp/comm-x", realHome: "/u", nodePrefix: "/n" });
    expect(s.startsWith("(version 1)\n(deny default)\n")).toBe(true);
    expect(s).toContain('(deny network-outbound (remote ip "localhost:*"))');
    expect(s).toContain('(subpath "/a b/copy")');
  });
});
