/**
 * 테스트 실행(P3 PR2a) 격리 프로필. 규칙을 바꾸면 세 실측(probe-sandbox·probe-escape·probe-reap, --deny-default)을 다시 돌리고 CHECK_POLICY_VERSION을 올린다.
 * 실측 스크립트(scripts/probe/sandbox.ts)는 이 파일을 다시 내보낸다.
 */
export type Rule = "file-write" | "home-read" | "net" | "localhost" | "unix" | "mach" | "signal";
export type ProfilePaths = { copy: string; home: string; tmp: string; realHome: string; nodePrefix: string };
const q = (p: string) => JSON.stringify(p); // SBPL 문자열 = JSON 문자열 표기와 같다

/**
 * 쓰기·unix 소켓은 사본·임시 HOME·TMPDIR만, HOME 아래 내용 읽기는 막고 사본·Node만 연다, 외부망·DNS·localhost 전체 차단,
 * mach-lookup은 libinfo(getpwuid, Node os.userInfo)만, signal은 같은 샌드박스만 (뒤 규칙이 앞 규칙을 덮는다, PR2a 확정).
 * unix 규칙은 IP 규칙보다 앞에 둔다: 뒤에 두면 `(deny network-outbound (remote unix-socket))`이 TCP까지 덮는다(실측). SBPL localhost는 ::1·이 컴퓨터 LAN 주소도 포함한다(실측).
 * omit: 원인 대조용으로 규칙 하나를 뺀다(실측 전용). localhost는 빼면 "*:*" deny에 걸리므로 allow로 바꾼다.
 */
export function profile(p: ProfilePaths & { allowLocalhost?: boolean; omit?: Rule; denyDefault?: boolean; extra?: string }): string {
  const inside = `(subpath ${q(p.copy)}) (subpath ${q(p.home)}) (subpath ${q(p.tmp)})`;
  const rules: Record<Rule, string> = {
    "file-write": `(deny file-write* (subpath "/"))\n(allow file-write* ${inside} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    "home-read": `(deny file-read-data (subpath ${q(p.realHome)}))\n(allow file-read-data ${inside} (subpath ${q(p.nodePrefix)}))`,
    // remote unix-socket 안에 경로 필터를 여러 개 넣으면 첫 번째만 먹는다(실측) → 경로마다 한 줄
    unix: [`(deny network-outbound (remote unix-socket))`, ...[p.copy, p.home, p.tmp].map((d) => `(allow network-outbound (remote unix-socket (subpath ${q(d)})))`)].join("\n"),
    net: `(deny network-outbound (remote ip "*:*"))`,
    localhost: `(${p.allowLocalhost || p.omit === "localhost" ? "allow" : "deny"} network-outbound (remote ip "localhost:*"))`,
    mach: `(deny mach-lookup)\n(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))`,
    signal: `(deny signal)\n(allow signal (target same-sandbox))`,
  };
  const body = (Object.keys(rules) as Rule[]).filter((r) => r !== p.omit || r === "localhost").map((r) => rules[r]);
  return `(version 1)\n${p.denyDefault ? DENY_DEFAULT_BASE : "(allow default)"}\n${p.extra ? `${p.extra}\n` : ""}${body.join("\n")}\n`;
}

/** (deny default) 실험용 바탕(실측 2026-12-24): 범주만 열고 경로·대상 제한은 아래 규칙이 덮는다. 여기 없는 범주(lsopen·iokit·IPC 세마포어·process-info 등)는 막힌다.
 * network-bind·inbound가 없으면 테스트의 listen이 EPERM으로 깨진다(실측). extra = 원인 대조용 추가 허용(바탕이 따로 막는 범주) */
const DENY_DEFAULT_BASE = "(deny default)\n(allow process-fork process-exec file-read* file-write* file-ioctl sysctl-read ipc-posix-shm* network-outbound network-bind network-inbound mach-lookup signal)";

/** 격리 정책 버전: 프로필·env·도우미를 바꾸면 올린다(PR2b가 승인에 묶음) */
export const CHECK_POLICY_VERSION = "2026-12-24.1";

/** 서버 테스트 실행 프로필: (deny default) 바탕(PR2a 계획 결정, 세 실측 pass) */
export const checkProfile = (p: ProfilePaths): string => profile({ ...p, denyDefault: true });
