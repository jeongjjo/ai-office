import { basename } from "node:path";

/** CLI 공통으로 넘기는 변수: 실행 경로·홈·로캘·터미널·임시 폴더·프록시(인증정보 없는 것만)·인증서·XDG */
const COMMON = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TZ", "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
]);

/** 프록시 값에 사용자명·비밀번호가 있는지 (스킴 없는 `user:pw@host:port`도). NO_PROXY는 호스트 목록이라 해당 없음 */
const PROXY_VAR = /^(https?|all)_proxy$/i;
const hasUserinfo = (v: string) => /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/@\s]+@/i.test(v);

/** 표준 로캘 변수. `LC_` 접두사로 받으면 `LC_TERMINAL`·임의의 `LC_*` 비밀값도 넘어간다 */
const LOCALE = new Set(["LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"]);

/**
 * 벤더 변수는 자기 CLI에만, 정확한 이름으로만 넘긴다(인증·접속·설정 경로). 접두사로 받으면 `OPENAI_ADMIN_KEY`나
 * 서버를 띄운 Claude Code 세션의 `CLAUDE_CODE_*` 토큰까지 넘어갔다. 로그인이 깨지면 여기에 이름을 추가한다.
 */
const VENDOR_VARS: Record<string, Set<string>> = {
  claude: new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]),
  codex: new Set(["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_HOME"]),
};

/**
 * 자식 CLI 환경변수 허용 목록. 서버 환경(토큰·클라우드 키 등)을 통째로 물려주면 Codex 셸이 읽을 수 있다(실측, 2026-12-21).
 * 필요한 변수가 빠져 로그인·실행이 깨지면 여기에 추가한다.
 */
export function cliEnv(cmd: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const vendor = VENDOR_VARS[basename(cmd)];
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    // 인증정보가 든 프록시 URL은 버린다: 모델 셸이 env를 그대로 읽는다(실측). 인증 프록시가 필요해지면 CLI 쪽 설정으로 풀 것
    if (PROXY_VAR.test(k) && hasUserinfo(v)) continue;
    if (COMMON.has(k) || LOCALE.has(k) || vendor?.has(k)) out[k] = v;
  }
  return out;
}
