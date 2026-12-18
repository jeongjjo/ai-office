import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";

export class LockedError extends Error {
  constructor(public port: number) {
    super(`다른 comm 서버가 같은 저장소를 사용 중입니다 (잠금 포트 127.0.0.1:${port} 사용 중)`);
    this.name = "LockedError";
  }
}

/** 저장소 경로로 정한 잠금 포트 (40000~49999) */
export function lockPort(dir: string): number {
  const h = createHash("sha1").update(resolve(dir)).digest();
  return 40000 + (h.readUInt32BE(0) % 10000);
}

/**
 * 저장소 폴더당 서버 하나만 돌게 잠근다. 잠금 없이 시작하면 두 번째 서버가 시작 시 정리(markInterrupted)로
 * 첫 서버의 진행 중 세션을 끊거나, 두 서버가 같은 파일에 동시에 쓴다.
 * PID 파일은 생성~기록 사이, 오래된 잠금 회수 사이에 경쟁이 생겨 쓰지 않는다. 대신 저장소 경로로 정한
 * 127.0.0.1 포트를 독점으로 연다: 동시에 시작해도 OS가 하나만 허용하고, 프로세스가 죽으면 OS가 풀어 준다.
 * (한계: 무관한 프로그램이 그 포트를 쓰고 있으면 잠긴 것으로 본다)
 */
export async function acquireLock(dir: string): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true });
  const port = lockPort(await realpath(dir));
  const server = createServer((sock) => sock.destroy());
  await new Promise<void>((ok, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? new LockedError(port) : e));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => ok());
  });
  server.unref(); // 잠금 때문에 프로세스가 안 끝나는 일은 없게
  return () => new Promise<void>((ok) => server.close(() => ok()));
}
