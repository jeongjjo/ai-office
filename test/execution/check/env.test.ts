import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkEnv } from "../../../server/execution/check/env.ts";

describe("checkEnv", () => {
  afterEach(() => { delete process.env.SECRET_TOKEN; });
  it("허용 목록 키만, 서버 env는 안 섞임", () => {
    process.env.SECRET_TOKEN = "x";
    const e = checkEnv({ home: "/h", tmp: "/t" });
    expect(Object.keys(e).sort()).toEqual(["CI", "HOME", "LANG", "PATH", "TMPDIR", "npm_config_audit", "npm_config_cache", "npm_config_fund", "npm_config_offline", "npm_config_update_notifier", "npm_config_userconfig"]);
    expect(e).toEqual({
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: "/h", TMPDIR: "/t", CI: "1", LANG: "en_US.UTF-8",
      npm_config_cache: "/h/.npm", npm_config_userconfig: "/h/.npmrc", npm_config_offline: "true",
      npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false",
    });
  });
});
