// 사용법: node --import tsx lock-child.ts <dir> — 잠금을 시도해 결과를 한 줄로 출력하고 잠시 붙잡는다
import { acquireLock } from "../../server/lock.ts";
const dir = process.argv[2];
try {
  const release = await acquireLock(dir);
  process.stdout.write("acquired\n");
  setTimeout(async () => {
    await release();
    process.exit(0);
  }, 1500);
} catch (e) {
  process.stdout.write(`locked:${(e as Error).name}\n`);
  process.exit(0);
}
