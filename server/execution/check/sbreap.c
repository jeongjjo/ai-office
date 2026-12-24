/*
 * P3 PR2a 테스트 실행 자손 정리 도우미 (샌드박스 밖에서 실행). 빌드: server/execution/check/helper.ts가 첫 사용 때 저장 루트 bin/에 만든다.
 *   sbreap scan <home-probe> <sibling-probe>   한 번 훑어 pid마다 분류를 JSON 줄로 출력
 *   sbreap reap <home-probe> <sibling-probe>   자손을 STOP → 재확인(분류·시작 시각) → KILL, 연속 3회 0개까지 반복
 *   sbreap watch <home-probe> <sibling-probe>  탐침을 만들고 {"event":"ready"} → stdin에 "reap\n"이 오거나 EOF(서버 사망)면
 *                                              탐침을 다시 만든 뒤 reap (reap 전 바꿔치기는 복구, reap 중 바꿔치기는 4)
 * 자손 = 비공개 API sandbox_check로 home-probe 쓰기 허용 + sibling-probe 쓰기 거부인 프로세스(가설, PR2a 토론 결론).
 * 탐침은 존재하는 파일이어야 한다: 없는 경로는 샌드박스와 무관하게 항상 거부(1)로 나온다(실측).
 * home은 테스트가 쓸 수 있으므로 시작할 때 탐침을 새로 만들고(링크 거부) 라운드마다 lstat inode가 그대로인지 본다. 바뀌면 판정을 믿지 않는다(4).
 * 경로는 호출자가 실경로로 넘긴다: 상위 폴더 realpath가 다르면 거부한다.
 * 종료 코드: 0 = 정리 완료, 2 = 판정 불가 있음, 3 = 수렴 못 함(50라운드), 4 = 탐침 이상, 64 = 사용법.
 * 시험용: SBREAP_TEST_SKEW=1이면 STOP 뒤 시작 시각을 1초 어긋나게 읽는다(재사용 PID 방어 경로 실측).
 */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <unistd.h>

extern const int SANDBOX_CHECK_NO_REPORT;
extern int sandbox_check(pid_t pid, const char *operation, int type, ...);
enum { SANDBOX_FILTER_PATH = 1 };

typedef struct { int ok; long long start_us; char stat; } Info;

static Info info(pid_t pid) {
  struct kinfo_proc kp; size_t len = sizeof kp; int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  Info r = {0, 0, 0};
  if (sysctl(mib, 4, &kp, &len, NULL, 0) != 0 || len == 0) return r;
  r.ok = 1; r.stat = kp.kp_proc.p_stat;
  r.start_us = (long long)kp.kp_proc.p_starttime.tv_sec * 1000000 + kp.kp_proc.p_starttime.tv_usec;
  return r;
}

static const char *home, *sib;
static int skew;

/* 1 = 자손, 0 = 무관, -1 = 판정 불가 */
static int classify(pid_t pid, int *h, int *s) {
  errno = 0; *h = sandbox_check(pid, "file-write-data", SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT, home);
  errno = 0; *s = sandbox_check(pid, "file-write-data", SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT, sib);
  if (*h < 0 || *s < 0) return -1;
  return *h == 0 && *s == 1;
}

/* 상위 폴더가 실경로 그대로인지 확인하고 탐침을 새로 만든다(O_EXCL|O_NOFOLLOW: 테스트가 미리 둔 링크·파일을 쓰지 않음) */
static int fresh(const char *p) {
  char dir[PATH_MAX], real[PATH_MAX];
  if (strlcpy(dir, p, sizeof dir) >= sizeof dir) return 0;
  char *slash = strrchr(dir, '/'); if (!slash || slash == dir) return 0; *slash = 0;
  if (!realpath(dir, real) || strcmp(dir, real)) return 0;
  if (unlink(p) && errno != ENOENT) return 0;
  int fd = open(p, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  return fd >= 0 && close(fd) == 0;
}

static int probes_ok(struct stat *a, struct stat *b) {
  struct stat x, y;
  if (lstat(home, &x) || lstat(sib, &y) || !S_ISREG(x.st_mode) || !S_ISREG(y.st_mode)) return 0;
  if (a->st_ino && (a->st_ino != x.st_ino || b->st_ino != y.st_ino)) return 0;
  *a = x; *b = y; return 1;
}

static int reap_loop(int reap) {
  struct stat hs = {0}, ss = {0};
  if (!fresh(home) || !fresh(sib) || !probes_ok(&hs, &ss)) { printf("{\"event\":\"probe_bad\"}\n"); return 4; }
  int indeterminate = 0, zero = 0;
  for (int round = 0; round < 50; round++) {
    int mib[3] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL}; size_t len = 0;
    if (sysctl(mib, 3, NULL, &len, NULL, 0)) { printf("{\"event\":\"list_failed\",\"errno\":%d}\n", errno); return 2; }
    len += 64 * sizeof(struct kinfo_proc);
    struct kinfo_proc *all = malloc(len);
    if (!all || sysctl(mib, 3, all, &len, NULL, 0)) { printf("{\"event\":\"list_failed\",\"errno\":%d}\n", errno); return 2; }
    int n = (int)(len / sizeof *all), found = 0;
    for (int i = 0; i < n; i++) {
      pid_t pid = all[i].kp_proc.p_pid;
      if (pid <= 0 || pid == getpid() || all[i].kp_proc.p_stat == SZOMB) continue;
      Info before = info(pid);
      if (!before.ok || before.stat == SZOMB) continue; /* 이미 끝남 */
      int h, s, c = classify(pid, &h, &s);
      if (c < 0) {
        if (!info(pid).ok) continue; /* 확인 중에 끝남 */
        indeterminate++;
        printf("{\"event\":\"indeterminate\",\"pid\":%d,\"home\":%d,\"sibling\":%d,\"errno\":%d}\n", pid, h, s, errno);
        continue;
      }
      if (!reap) { printf("{\"event\":\"scan\",\"pid\":%d,\"start\":%lld,\"verdict\":\"%s\"}\n", pid, before.start_us, c ? "descendant" : "unrelated"); continue; }
      if (!c) continue;
      found++;
      if (kill(pid, SIGSTOP) != 0) {
        if (errno == ESRCH) continue; /* 그 사이 끝남 */
        indeterminate++; printf("{\"event\":\"indeterminate\",\"pid\":%d,\"stage\":\"stop\",\"errno\":%d}\n", pid, errno); continue;
      }
      /* kill은 신호를 걸어 둘 뿐이다: 실제로 멈춘 뒤에만 재확인한다(멈춘 프로세스는 끝나지 않아 PID가 바뀌지 않음) */
      Info st = info(pid);
      for (int w = 0; st.ok && st.stat != SSTOP && st.stat != SZOMB && w < 250; w++) { usleep(2000); st = info(pid); }
      if (!st.ok || st.stat == SZOMB) continue; /* 그 사이 끝남 */
      if (st.stat != SSTOP) { indeterminate++; printf("{\"event\":\"indeterminate\",\"pid\":%d,\"stage\":\"stop-wait\",\"stat\":%d}\n", pid, st.stat); continue; }
      Info after = info(pid); int h2, s2, c2 = classify(pid, &h2, &s2);
      if (skew) after.start_us += 1000000;
      if (after.ok && after.start_us == before.start_us && c2 == 1) {
        int r = kill(pid, SIGKILL);
        printf("{\"event\":\"killed\",\"pid\":%d,\"start\":%lld,\"ok\":%s}\n", pid, before.start_us, r == 0 ? "true" : "false");
      } else if (after.ok) {
        kill(pid, SIGCONT); /* 그 사이 다른 프로세스가 PID를 받았다 */
        printf("{\"event\":\"reused\",\"pid\":%d,\"start\":%lld,\"now\":%lld}\n", pid, before.start_us, after.start_us);
      }
    }
    free(all);
    if (!reap) return indeterminate ? 2 : 0;
    if (!probes_ok(&hs, &ss)) { printf("{\"event\":\"probe_bad\"}\n"); return 4; } /* 라운드 중 탐침이 바뀌면 그 라운드 분류를 믿을 수 없다 */
    zero = found ? 0 : zero + 1;
    printf("{\"event\":\"round\",\"round\":%d,\"found\":%d}\n", round, found);
    if (zero >= 3) return indeterminate ? 2 : 0;
    usleep(20000);
  }
  return 3;
}

int main(int argc, char **argv) {
  if (argc != 4 || (strcmp(argv[1], "scan") && strcmp(argv[1], "reap") && strcmp(argv[1], "watch"))) { fprintf(stderr, "usage: sbreap scan|reap|watch <home-probe> <sibling-probe>\n"); return 64; }
  /* 서버가 죽으면 stdout 읽는 쪽도 닫힌다: SIGPIPE 기본 동작(종료)이면 reap 중 첫 printf에서 죽어 자손이 남는다(리뷰 실측) */
  signal(SIGPIPE, SIG_IGN);
  home = argv[2]; sib = argv[3]; skew = getenv("SBREAP_TEST_SKEW") != NULL;
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (!strcmp(argv[1], "watch")) {
    struct stat hs = {0}, ss = {0};
    if (!fresh(home) || !fresh(sib) || !probes_ok(&hs, &ss)) { printf("{\"event\":\"probe_bad\"}\n"); return 4; }
    printf("{\"event\":\"ready\"}\n");
    char buf[16];
    for (;;) { /* "reap\n"·EOF·오류 모두 정리 시작 (서버가 죽으면 EOF) */
      ssize_t n = read(0, buf, sizeof buf);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0 || memchr(buf, '\n', (size_t)n)) break;
    }
  }
  return reap_loop(strcmp(argv[1], "scan") != 0);
}
