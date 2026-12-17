import { mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

export class LockedError extends Error {
  constructor(public pid: number) {
    super(`다른 comm 서버(pid ${pid})가 같은 저장소를 사용 중입니다`);
  }
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // 존재하지만 권한 없음
  }
}

/**
 * 저장소 폴더당 서버 하나만 돌게 잠근다. 잠금 없이 시작하면 두 번째 서버가 시작 시 정리(markInterrupted)로
 * 첫 서버의 진행 중 세션을 끊거나, 두 서버가 같은 파일에 동시에 쓴다. 죽은 pid의 잠금은 넘겨받는다.
 */
export async function acquireLock(dir: string): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, ".server.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(path, "wx");
      await fh.writeFile(String(process.pid));
      await fh.close();
      return async () => {
        const owner = await readFile(path, "utf8").catch(() => "");
        if (owner.trim() === String(process.pid)) await rm(path, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number((await readFile(path, "utf8").catch(() => "")).trim());
      if (alive(pid) && pid !== process.pid) throw new LockedError(pid);
      await rm(path, { force: true }); // 비정상 종료로 남은 잠금
    }
  }
  throw new Error(`잠금을 얻지 못했습니다: ${path}`);
}
