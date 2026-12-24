import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CommError, list, parseDraft, preview, save, settled, start, wait, type Deps } from "../../scripts/comm-discuss.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

type Call = { url: string; init?: RequestInit };
/** 가짜 서버: 응답 함수 목록을 차례로 쓰고, 부른 요청을 기록한다 */
function setup(responses: ((c: Call) => Response | Promise<Response>)[] = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "comm-discuss-")));
  roots.push(root);
  const docsDir = join(root, "docs");
  mkdirSync(docsDir);
  const calls: Call[] = [];
  const logs: string[] = [];
  const d: Deps = {
    dataDir: join(root, "data"), docsDir, port: 4317, log: (s) => logs.push(s),
    fetch: (async (url: string, init?: RequestInit) => {
      const c = { url, init };
      calls.push(c);
      const r = responses.shift();
      if (!r) throw new Error("예상 밖 요청");
      return r(c);
    }) as typeof fetch,
  };
  const draft = (head: object, topic = "주제") => { const f = join(root, `draft-${calls.length}-${Math.random()}.md`); writeFileSync(f, `---\n${JSON.stringify(head)}\n---\n${topic}\n`); return f; };
  const posts = () => calls.filter((c) => c.init?.method === "POST").length;
  return { root, d, calls, logs, draft, posts };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const HEAD = { participants: [{ agentId: "claude", role: "proposer" }, { agentId: "codex", role: "critic" }], rounds: 2 };

describe("parseDraft", () => {
  const t = (head: object, topic = "주제") => () => parseDraft(`---\n${JSON.stringify(head)}\n---\n${topic}`);
  it("허용 필드만 POST 본문으로", () => expect(t(HEAD)()).toEqual({ topic: "주제", ...HEAD }));
  it("실행 모드·라운드마다 확인·모르는 필드는 거부", () => {
    for (const k of ["mode", "confirmEachRound", "workspaceDir"]) expect(t({ ...HEAD, [k]: true })).toThrow(CommError);
    expect(t({ participants: [{ agentId: "claude", role: "proposer", mode: "execute" }] })).toThrow(/participants/);
  });
  it("주제 4000자 경계", () => {
    expect(t(HEAD, "가".repeat(4000))().topic).toHaveLength(4000);
    expect(t(HEAD, "가".repeat(4001))).toThrow(/4000/);
  });
  it("앞머리 없음·빈 주제·상대 참고 폴더는 거부", () => {
    expect(() => parseDraft("주제만")).toThrow(CommError);
    expect(t(HEAD, "  ")).toThrow(/비었다/);
    expect(t({ ...HEAD, referenceDir: "docs" })).toThrow(/절대경로/);
  });
});

describe("preview·start", () => {
  it("승인 1회 → POST 1회, 허용 필드만 루프백으로 보내고 리디렉션 금지, 세션 ID 기록", async () => {
    const s = setup([json(200, { id: "abc123" })]);
    const f = s.draft(HEAD);
    const { approvalId } = preview(s.d, f);
    expect(s.logs[0]).toContain("주제");
    expect(await start(s.d, f, approvalId)).toBe("abc123");
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.url).toBe("http://127.0.0.1:4317/api/sessions");
    expect(s.calls[0]!.init?.redirect).toBe("error");
    expect(JSON.parse(String(s.calls[0]!.init?.body))).toEqual({ topic: "주제", ...HEAD });
    const rec = JSON.parse(readFileSync(join(s.d.dataDir, "comm", "starts", `${approvalId}.json`), "utf8"));
    expect(rec).toMatchObject({ approvalId, sessionId: "abc123" });
    expect(Object.keys(rec).sort()).toEqual(["approvalId", "at", "hash", "sessionId"]);
  });

  it("승인 없이·승인 뒤 초안 변경·참고 폴더 링크 대상 변경 → POST 0회", async () => {
    const s = setup();
    await expect(start(s.d, s.draft(HEAD), "00000000-0000-0000-0000-000000000000")).rejects.toThrow(/승인 ID/);
    const f = s.draft(HEAD);
    const a = preview(s.d, f).approvalId;
    writeFileSync(f, readFileSync(f, "utf8").replace("주제", "바뀐 주제"));
    await expect(start(s.d, f, a)).rejects.toThrow(/바뀌었다/);
    const x = join(s.root, "x"), y = join(s.root, "y"), link = join(s.root, "ref");
    mkdirSync(x); mkdirSync(y); symlinkSync(x, link);
    const g = s.draft({ ...HEAD, referenceDir: link });
    const b = preview(s.d, g).approvalId;
    unlinkSync(link); symlinkSync(y, link);
    await expect(start(s.d, g, b)).rejects.toThrow(/바뀌었다/);
    expect(s.posts()).toBe(0);
  });

  it("같은 승인으로 동시에 두 번 → POST 1회, 같은 내용도 새로 승인하면 다시 시작", async () => {
    const s = setup([json(200, { id: "s1" }), json(200, { id: "s2" })]);
    const f = s.draft(HEAD);
    const a = preview(s.d, f).approvalId;
    const r = await Promise.allSettled([start(s.d, f, a), start(s.d, f, a)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(s.posts()).toBe(1);
    expect(await start(s.d, f, preview(s.d, f).approvalId)).toBe("s2");
  });

  it("409·400·응답 유실 → 재전송 0회, 승인은 소비됨", async () => {
    for (const r of [json(409, { error: "busy" }), json(400, { error: "bad" }), () => { throw new TypeError("fetch failed"); }]) {
      const s = setup([r]);
      const f = s.draft(HEAD);
      const a = preview(s.d, f).approvalId;
      await expect(start(s.d, f, a)).rejects.toThrow(CommError);
      await expect(start(s.d, f, a)).rejects.toThrow(/이미 쓴|없거나/);
      expect(s.posts()).toBe(1);
    }
  });
});

describe("wait·settled", () => {
  const ev = (...e: object[]) => e as { type: string; status?: string; result?: string }[];
  it("done + 마지막 session_end에 결론일 때만 성공", () => {
    expect(settled({ meta: { status: "done", topic: "" }, events: ev({ type: "session_end", status: "done", result: "결론" }) })).toEqual({ done: true, result: "결론" });
    for (const status of ["failed", "stopped", "interrupted"]) {
      expect(settled({ meta: { status, topic: "" }, events: ev({ type: "session_end", status }) })).toEqual({ done: false, ended: true });
    }
  });
  it("후속 질문이 실패하면 옛 결론을 내지 않는다", () => {
    const events = ev({ type: "session_end", status: "done", result: "옛 결론" }, { type: "turn_end" }, { type: "session_end", status: "failed" });
    expect(settled({ meta: { status: "failed", topic: "" }, events })).toEqual({ done: false, ended: true });
    // 후속이 결론 없이 done으로 끝나도 옛 결론은 성공이 아니다
    expect(settled({ meta: { status: "done", topic: "" }, events: ev(events[0]!, { type: "session_end", status: "done" }) }).done).toBe(false);
  });
  it("진행 중이면 폴링하다 확정되면 결론, 시간이 넘으면 조회만 재개 안내", async () => {
    const running = json(200, { meta: { status: "running", topic: "" }, events: ev({ type: "session_end", status: "done", result: "옛" }) });
    const s = setup([running, json(200, { meta: { status: "done", topic: "" }, events: ev({ type: "session_end", status: "done", result: "새 결론" }) })]);
    expect(await wait(s.d, "abc", 60, 1)).toBe("새 결론");
    const t = setup([running]);
    await expect(wait(t.d, "abc", 0, 1)).rejects.toThrow(/wait abc/);
    expect(t.posts()).toBe(0);
  });
  it("list는 최근 순", async () => {
    const s = setup([json(200, [{ id: "a", topic: "옛", status: "done", createdAt: "2026-01-01" }, { id: "b", topic: "새\n둘째 줄", status: "running", createdAt: "2026-02-01" }])]);
    expect((await list(s.d)).map((r) => r.split(" ")[0])).toEqual(["b", "a"]);
  });
});

describe("save", () => {
  it("새 파일만 만든다: 덮어쓰기·파일 링크·폴더 링크·경로 이름 거부", () => {
    const s = setup();
    save(s.d, "2026-12-24-x.md", "본문");
    expect(readFileSync(join(s.d.docsDir, "2026-12-24-x.md"), "utf8")).toBe("본문");
    expect(() => save(s.d, "2026-12-24-x.md", "덮어쓰기")).toThrow(/이미 있거나/);
    symlinkSync(join(s.root, "밖.md"), join(s.d.docsDir, "link.md"));
    expect(() => save(s.d, "link.md", "x")).toThrow(/이미 있거나/);
    expect(readdirSync(s.root)).not.toContain("밖.md");
    for (const n of ["../x.md", "a/b.md", ".x.md", "x.txt"]) expect(() => save(s.d, n, "x")).toThrow(/파일 이름/);
    const linked = { ...s.d, docsDir: join(s.root, "docs-link") };
    symlinkSync(s.d.docsDir, linked.docsDir);
    expect(() => save(linked, "y.md", "x")).toThrow(/링크/);
  });
});
