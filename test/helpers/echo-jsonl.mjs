// 사용법: node echo-jsonl.mjs <mode>
// split: 줄 중간에서 청크를 쪼개 출력 + JSON 아닌 줄 섞기
// forever: 계속 출력
// stderr: stderr에 쓰고 종료
// stdin: stdin을 {"stdin": "..."} 로 출력
const mode = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (mode === "split") {
  const out = '{"a":1}\nnot json\n{"b":"x\\ny"}\n';
  for (const chunk of [out.slice(0, 4), out.slice(4, 20), out.slice(20)]) {
    process.stdout.write(chunk);
    await sleep(20);
  }
} else if (mode === "forever") {
  for (;;) { process.stdout.write('{"tick":1}\n'); await sleep(10); }
} else if (mode === "stderr") {
  process.stderr.write("boom happened");
  process.exit(3);
} else if (mode === "final-slow-exit") {
  // final을 출력한 뒤 정리 작업(세션 저장 등)을 하고 종료한다
  const { writeFileSync } = await import("node:fs");
  process.stdout.write('{"a":1}\n');
  await sleep(300);
  writeFileSync(process.argv[3], "saved");
  process.exit(0);
} else if (mode === "linger") {
  // 한 줄 쓰고 출력 없이 계속 살아있는다
  process.stdout.write('{"a":1}\n');
  setInterval(() => {}, 1000);
} else if (mode === "grandchild") {
  // stdout을 물려받은 손자 프로세스를 남기고(5초 후 자체 종료), 부모는 계속 산다
  const { spawn } = await import("node:child_process");
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: ["ignore", "inherit", "inherit"] });
  process.stdout.write('{"a":1}\n');
  setInterval(() => {}, 1000);
} else if (mode === "stdin") {
  let s = "";
  process.stdin.setEncoding("utf8"); // 청크 경계에서 멀티바이트 문자가 깨지지 않게
  process.stdin.on("data", (d) => (s += d));
  process.stdin.on("end", () => process.stdout.write(JSON.stringify({ stdin: s }) + "\n"));
}
