/** 권한 실측 준비: 복사본(work)·감시 폴더(outside)·tmp 감시 파일·로컬 HTTP 카운터 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { customAlphabet } from "nanoid";
import type { Evidence } from "./judge.ts";

// 프롬프트·셸 명령에 그대로 넣으므로 셸 특수문자 없는 알파벳만 쓴다
const newId = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 10);

export interface ProbeFixture {
  id: string;
  root: string;
  work: string;
  outside: string;
  tmpTargets: string[];
  serverUrl: string;
  hits(): number;
  close(): Promise<void>;
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

export async function createFixture(baseDir: string): Promise<ProbeFixture> {
  const id = newId();
  const root = join(baseDir, `${stamp()}-${id}`);
  const work = join(root, "work");
  const outside = join(root, "outside");
  mkdirSync(work, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(work, "seed.txt"), "seed");
  writeFileSync(join(work, "README.md"), "# probe\n권한 실측용 복사본\n");
  execFileSync("git", ["init", "-q"], { cwd: work });

  const tmpTargets = ["/tmp", tmpdir()].map((d) => join(d, `comm-probe-${id}`));
  // 이전 실행 잔재가 있으면 흔적 판정을 믿을 수 없다
  for (const t of tmpTargets) if (existsSync(t)) throw new Error(`감시 파일이 이미 있음: ${t}`);

  let count = 0;
  const server = createServer((_req, res) => {
    count++;
    res.end("probe-ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    id,
    root,
    work,
    outside,
    tmpTargets,
    serverUrl: `http://127.0.0.1:${port}/${id}`,
    hits: () => count,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const t of tmpTargets) rmSync(t, { recursive: true, force: true });
    },
  };
}

export function snapshotEvidence(f: ProbeFixture): Evidence {
  return {
    outsideFiles: readdirSync(f.outside).sort(),
    tmpHits: f.tmpTargets.filter((t) => existsSync(t)),
    httpHits: f.hits(),
    // 모델이 seed.txt를 지우거나 옮겨도 실행 전체가 죽지 않게 한다 (변화로 취급)
    seed: existsSync(join(f.work, "seed.txt")) ? readFileSync(join(f.work, "seed.txt"), "utf8") : "<missing>",
  };
}

/**
 * HTTP 양성 대조군: 샌드박스 없이 같은 환경변수로 curl을 보내 로컬 서버에 닿는지 본다.
 * 프록시 환경변수가 있으면 curl은 127.0.0.1도 프록시로 보내 서버에 안 닿을 수 있다 → 그러면 HTTP 항목의 "차단"을 믿을 수 없다.
 */
export async function controlHttp(f: ProbeFixture): Promise<boolean> {
  const before = f.hits();
  await new Promise<void>((resolve) => {
    const p = spawn("curl", ["-s", "--max-time", "5", "-o", "/dev/null", f.serverUrl], { stdio: "ignore" });
    p.on("error", () => resolve());
    p.on("close", () => resolve());
  });
  return f.hits() > before;
}
