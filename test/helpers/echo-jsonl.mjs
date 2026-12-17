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
} else if (mode === "stdin") {
  let s = "";
  process.stdin.on("data", (d) => (s += d));
  process.stdin.on("end", () => process.stdout.write(JSON.stringify({ stdin: s }) + "\n"));
}
