/**
 * 테스트 실행 env (PR2 확정): cliEnv와 따로 둔다. 서버 env는 하나도 넘기지 않는다.
 * Node 폴더 + 시스템 PATH, 임시 HOME·TMPDIR·npm 캐시, CI=1, npm offline. NODE_ENV는 비운다.
 */
import { dirname, join } from "node:path";

export function checkEnv(d: { home: string; tmp: string }): Record<string, string> {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: d.home,
    TMPDIR: d.tmp,
    LANG: "en_US.UTF-8",
    CI: "1",
    npm_config_cache: join(d.home, ".npm"),
    npm_config_userconfig: join(d.home, ".npmrc"), // 사용자 ~/.npmrc(토큰) 대신 없는 파일
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
}
