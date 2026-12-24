/** 모듈 전체 해시 워커 (deps.ts hashModules): 수천 파일 해시가 서버 이벤트 루프를 막지 않게 */
import { parentPort, workerData } from "node:worker_threads";
import { hashEntries, scanTree } from "../manifest.ts";
import { MODULE_SKIP } from "./deps.ts";

const dir = workerData as string;
const entries = scanTree(dir, (e) => (MODULE_SKIP.has(e.path.split("/").pop()!) ? "skip" : undefined))
  .filter((e) => !e.path.split("/").some((s) => MODULE_SKIP.has(s)));
parentPort!.postMessage(hashEntries(entries));
