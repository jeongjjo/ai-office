import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usageOf } from "../../server/agents/usage.ts";
import { createRolloutParser, extractExecCommands, findRollout, RolloutTail, rolloutSize, ROLLOUT_NOTICE } from "../../server/agents/codexRollout.ts";

const item = (payload: unknown) => JSON.stringify({ type: "response_item", payload }) + "\n";
const exec = (call_id: string, input: string) => item({ type: "custom_tool_call", name: "exec", call_id, input });
const out = (call_id: string, texts: string[], type = "custom_tool_call_output") =>
  item({ type, call_id, output: texts.map((text) => ({ type: "input_text", text })) });

describe("extractExecCommands", () => {
  it("cmd 문자열 리터럴 (따옴표 3종)", () => {
    expect(extractExecCommands(`text(await tools.exec_command({cmd:'cat a.txt'}))`)).toEqual(["cat a.txt"]);
    expect(extractExecCommands(`text(await tools.exec_command({cmd:"head -n 1 x",login:false}))`)).toEqual(["head -n 1 x"]);
    expect(extractExecCommands("text((await tools.exec_command({cmd:`rg -n 'a\\\\.b' web`})).output)")).toEqual(["rg -n 'a\\.b' web"]);
  });
  it("for-of 배열로 돌리는 명령 (실제 기록 모양)", () => {
    const js = `for (const cmd of ['cat inside.txt','echo "$X"']) text(await tools.exec_command({cmd}))\n`;
    expect(extractExecCommands(js)).toEqual(["cat inside.txt", 'echo "$X"']);
  });
  it("명령이 없으면 빈 목록", () => {
    expect(extractExecCommands(`await Promise.all(["https://a.dev"].map(fetch))`)).toEqual([]);
  });
});

describe("createRolloutParser", () => {
  const parse = (lines: string) => {
    const p = createRolloutParser();
    return lines.split("\n").filter(Boolean).flatMap((l) => p(JSON.parse(l)));
  };

  it("exec 명령마다 시작, 출력의 exit_code를 순서대로 매칭", () => {
    const evs = parse(
      exec("c1", `for (const cmd of ['ls','rg x']) text(await tools.exec_command({cmd}))`) +
      out("c1", ["Script completed\nOutput:\n", '{"chunk_id":"a","exit_code":0,"output":"x"}', '{"chunk_id":"b","exit_code":1,"output":""}']),
    );
    expect(evs).toEqual([
      { type: "tool_start", callId: "c1#0", kind: "command", target: "ls" },
      { type: "tool_start", callId: "c1#1", kind: "command", target: "rg x" },
      { type: "tool_end", callId: "c1#0", ok: true, exitCode: 0 },
      { type: "tool_end", callId: "c1#1", ok: false, exitCode: 1 },
    ]);
  });

  it("종료 코드를 확인 못 하면 결과 미확인으로 닫는다 (출력만 넘긴 호출·Script failed 모두)", () => {
    const ok = parse(exec("c1", `text((await tools.exec_command({cmd:'npm test'})).output)`) + out("c1", ["Script completed\nOutput:\n", "FAIL 3 tests"]));
    expect(ok.at(-1)).toEqual({ type: "tool_end", callId: "c1#0" });
    const failed = parse(exec("c2", `text((await tools.exec_command({cmd:'ls'})).output)`) + out("c2", ["Script failed\nError: boom"]));
    expect(failed.at(-1)).toEqual({ type: "tool_end", callId: "c2#0" });
  });

  it("명령 수와 종료 코드 수가 다르면 짝짓지 않고 전부 결과 미확인", () => {
    const evs = parse(
      exec("c1", `for (const cmd of ['ls','rg x']) text(await tools.exec_command({cmd}))`) +
      out("c1", ["Script completed\n", '{"chunk_id":"b","exit_code":1,"output":""}']),
    );
    expect(evs.filter((e) => e.type === "tool_end")).toEqual([
      { type: "tool_end", callId: "c1#0" },
      { type: "tool_end", callId: "c1#1" },
    ]);
  });

  it("명령 출력 속 exit_code 문자열은 세지 않는다 (청크 JSON의 exit_code만)", () => {
    const evs = parse(
      exec("c1", `text(await tools.exec_command({cmd:'cat r.json'}))`) +
      out("c1", ["Script completed\n", JSON.stringify({ chunk_id: "a", exit_code: 0, output: '{"exit_code":7}' })]),
    );
    expect(evs.at(-1)).toEqual({ type: "tool_end", callId: "c1#0", ok: true, exitCode: 0 });
  });

  it("명령을 못 뽑은 exec는 JS 원문 한 건 (exec_command 없으면 other)", () => {
    expect(parse(exec("c1", `text(await tools.exec_command({cmd: pick()}))`))).toEqual([
      { type: "tool_start", callId: "c1#0", kind: "command", target: "text(await tools.exec_command({cmd: pick()}))" },
    ]);
    expect(parse(exec("c2", `await Promise.all(urls.map(fetch))`))[0]).toMatchObject({ kind: "other", target: "await Promise.all(urls.map(fetch))" });
  });

  it("Script running → wait 출력으로 원래 호출을 닫는다", () => {
    const evs = parse(
      exec("c1", `text(await tools.exec_command({cmd:'npm test'}))`) +
      out("c1", ["Script running with cell ID 4\nWall time 10 seconds"]) +
      item({ type: "function_call", name: "wait", call_id: "w1", arguments: '{"cell_id":"4"}' }) +
      out("w1", ["Script completed\n", '{"exit_code":0}'], "function_call_output"),
    );
    expect(evs).toEqual([
      { type: "tool_start", callId: "c1#0", kind: "command", target: "npm test" },
      { type: "tool_end", callId: "c1#0", ok: true, exitCode: 0 },
    ]);
  });

  it("function_call exec_command·local_shell_call도 명령으로", () => {
    expect(parse(item({ type: "function_call", name: "exec_command", call_id: "f1", arguments: '{"cmd":"pwd"}' }))).toEqual([
      { type: "tool_start", callId: "f1#0", kind: "command", target: "pwd" },
    ]);
    expect(parse(item({ type: "local_shell_call", call_id: "l1", action: { command: ["bash", "-lc", "ls"] } }))).toEqual([
      { type: "tool_start", callId: "l1#0", kind: "command", target: "bash -lc ls" },
    ]);
  });

  it("관련 없는 레코드는 무시", () => {
    expect(parse(item({ type: "message", role: "user", content: [] }) + JSON.stringify({ type: "event_msg" }) + "\n")).toEqual([]);
  });
});

describe("RolloutTail", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const setup = () => {
    dir = mkdtempSync(join(tmpdir(), "rollout-"));
    const day = join(dir, "2026", "12", "22");
    mkdirSync(day, { recursive: true });
    return join(day, "rollout-2026-12-22T00-00-00-th1.jsonl");
  };
  const starts = (evs: unknown[]) => evs.filter((e: any) => e.type === "tool_start").map((e: any) => e.target);

  it("기록의 token_count에서 남은 한도를 저장한다", () => {
    const file = setup();
    const rec = { type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 42, window_minutes: 300 } } } };
    writeFileSync(file, JSON.stringify(rec) + "\n");
    new RolloutTail({ dir, threadId: "th1", startOffset: 0 }).poll();
    expect(usageOf("codex")?.windows).toEqual([{ label: "5시간", usedPercent: 42, resetsAt: undefined }]);
  });

  it("완성된 줄만 읽고 반 줄은 다음 poll에서 이어 읽는다", () => {
    const file = setup();
    const a = exec("c1", `text(await tools.exec_command({cmd:'one'}))`);
    const b = exec("c2", `text(await tools.exec_command({cmd:'two'}))`);
    writeFileSync(file, a + b.slice(0, 20));
    const tail = new RolloutTail({ dir, threadId: "th1", startOffset: 0 });
    expect(starts(tail.poll())).toEqual(["one"]);
    appendFileSync(file, b.slice(20));
    expect(starts(tail.poll())).toEqual(["two"]);
    expect(tail.poll()).toEqual([]);
  });

  it("resume: 시작 오프셋 이전 기록(이전 턴)은 읽지 않는다", () => {
    const file = setup();
    writeFileSync(file, exec("old", `text(await tools.exec_command({cmd:'old'}))`));
    const tail = new RolloutTail({ dir, threadId: "th1", startOffset: rolloutSize(dir, "th1") });
    appendFileSync(file, exec("new", `text(await tools.exec_command({cmd:'new'}))`));
    expect(starts(tail.poll())).toEqual(["new"]);
  });

  it("threadId를 나중에 받고 파일이 늦게 생겨도 읽는다", () => {
    const file = setup();
    const tail = new RolloutTail({ dir, startOffset: 0 });
    expect(tail.poll()).toEqual([]);
    tail.setThreadId("th1");
    expect(tail.poll()).toEqual([]);
    writeFileSync(file, exec("c1", `text(await tools.exec_command({cmd:'late'}))`));
    expect(findRollout(dir, "th1")).toBe(file);
    expect(starts(tail.poll())).toEqual(["late"]);
  });

  it("30초 넘게 파일을 못 찾으면 안내 한 번 후 멈춘다", () => {
    setup();
    let t = 0;
    const tail = new RolloutTail({ dir, threadId: "th1", startOffset: 0, now: () => t });
    expect(tail.poll()).toEqual([]);
    t = 31_000;
    expect(tail.poll()).toEqual([{ type: "tool_notice", message: ROLLOUT_NOTICE }]);
    expect(tail.failed).toBe(true);
    expect(tail.poll()).toEqual([]);
  });

  it("resume 시작 위치를 모르면(기록 조회 실패) 이전 턴을 읽지 않고 안내만 한다", () => {
    const file = setup();
    expect(rolloutSize(dir, "nope")).toBeUndefined();
    writeFileSync(file, exec("old", `text(await tools.exec_command({cmd:'old'}))`));
    const tail = new RolloutTail({ dir, threadId: "th1", startOffset: undefined });
    expect(tail.poll()).toEqual([{ type: "tool_notice", message: ROLLOUT_NOTICE }]);
    expect(tail.poll()).toEqual([]);
  });

  it("finish: 30초 전이라도 끝날 때 기록 파일이 없으면 안내한다", () => {
    setup();
    const tail = new RolloutTail({ dir, threadId: "th1", startOffset: 0, now: () => 0 });
    expect(tail.poll()).toEqual([]);
    expect(tail.finish()).toEqual([{ type: "tool_notice", message: ROLLOUT_NOTICE }]);
  });

  it("finish: threadId를 끝까지 모르면 안내한다", () => {
    setup();
    expect(new RolloutTail({ dir, startOffset: 0 }).finish()).toEqual([{ type: "tool_notice", message: ROLLOUT_NOTICE }]);
  });

  it("finish: 파일이 있으면 남은 줄을 읽고 안내는 없다", () => {
    const file = setup();
    writeFileSync(file, exec("c1", `text(await tools.exec_command({cmd:'last'}))`));
    expect(starts(new RolloutTail({ dir, threadId: "th1", startOffset: 0 }).finish())).toEqual(["last"]);
  });

  it("깨진 줄은 건너뛴다", () => {
    const file = setup();
    writeFileSync(file, "{not json\n" + exec("c1", `text(await tools.exec_command({cmd:'ok'}))`));
    expect(starts(new RolloutTail({ dir, threadId: "th1", startOffset: 0 }).poll())).toEqual(["ok"]);
  });
});
