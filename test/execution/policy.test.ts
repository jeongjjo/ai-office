import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildClaudeArgs, instructionExcludes } from "../../server/agents/claudeCli.ts";
import { buildCodexArgs, CODEX_REVIEWER_ARGS } from "../../server/agents/codexCli.ts";
import { StaleApprovalError } from "../../server/execution/approval.ts";
import { freezeCandidate } from "../../server/execution/changes.ts";
import { WORKSPACE_MARKER } from "../../server/execution/manifest.ts";
import { buildRoleInput, parseReview, PolicyError, REVIEW_FORMAT, type RoleRequest } from "../../server/execution/policy.ts";
import { makeEnv, workspace } from "./helpers.ts";

let env: ReturnType<typeof makeEnv>;
beforeEach(() => (env = makeEnv()));
afterEach(() => env.cleanup());

const claude = { adapter: "claude-cli" as const };
const codex = { adapter: "codex-cli" as const };
const common = { prompt: "p", systemPrompt: "S", signal: new AbortController().signal };
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const settingsOf = (args: string[]) => JSON.parse(after(args, "--settings")!) as { autoMemoryEnabled: boolean; claudeMdExcludes: string[] };

describe("구현자", () => {
  it("검증된 사본을 cwd로, 쓰기, 참고 폴더·resume 없음", () => {
    const ws = workspace(env);
    const input = buildRoleInput({ ...common, role: "implementer", agent: claude, workspace: ws });
    expect(input).toMatchObject({ cwd: ws.dir, writable: true, mode: "execute", execution: { role: "implementer", workspaceDir: ws.dir } });
    expect(input.referenceDir).toBeUndefined();
    const args = buildClaudeArgs(input);
    expect(args).toContain("acceptEdits");
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--resume");
    expect(after(args, "--tools")).toBe("Read,Glob,Grep,Edit,Write");
    const s = settingsOf(args);
    expect(s.autoMemoryEnabled).toBe(false);
    // 상위·전역 지침은 제외, 사본 자신의 지침은 허용
    expect(s.claudeMdExcludes).toContain(join(dirname(ws.dir), "CLAUDE.md"));
    expect(s.claudeMdExcludes).toContain("/CLAUDE.md");
    expect(s.claudeMdExcludes).toContain(join(homedir(), ".claude", "CLAUDE.md"));
    expect(s.claudeMdExcludes).not.toContain(join(ws.dir, "CLAUDE.md"));
    expect(s.claudeMdExcludes).not.toContain(join(ws.dir, "**"));
  });

  it.each<[string, (ws: ReturnType<typeof workspace>) => RoleRequest]>([
    ["resumeId", (ws) => ({ ...common, role: "implementer", agent: claude, workspace: ws, resumeId: "other-role" })],
    ["referenceDir", (ws) => ({ ...common, role: "implementer", agent: claude, workspace: ws, referenceDir: env.src })],
    ["Codex 구현자", (ws) => ({ ...common, role: "implementer", agent: codex, workspace: ws })],
    ["로컬 LLM 구현자", (ws) => ({ ...common, role: "implementer", agent: { adapter: "openai-compat" }, workspace: ws })],
    ["복제한 사본 객체", (ws) => ({ ...common, role: "implementer", agent: claude, workspace: { ...ws } })],
    ["알 수 없는 역할", (ws) => ({ ...common, role: "planner", agent: claude, workspace: ws }) as unknown as RoleRequest],
  ])("%s → 입력을 돌려주지 않고 예외", (_n, make) => {
    const ws = workspace(env);
    expect(() => buildRoleInput(make(ws))).toThrow(PolicyError);
  });

  it("소유 표시가 없거나 다른 사본의 것이면 거부", () => {
    const ws = workspace(env);
    writeFileSync(join(ws.dir, WORKSPACE_MARKER), JSON.stringify({ id: "x", candidate: "a" }));
    expect(() => buildRoleInput({ ...common, role: "implementer", agent: claude, workspace: ws })).toThrow(/이 작업 사본의 것이 아니다/);
    unlinkSync(join(ws.dir, WORKSPACE_MARKER));
    expect(() => buildRoleInput({ ...common, role: "implementer", agent: claude, workspace: ws })).toThrow(/소유 표시가 없다/);
  });
});

describe("검토자", () => {
  const reviewer = (agent: RoleRequest["agent"], extra: object = {}) => {
    const ws = workspace(env);
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 3;\n");
    return { ws, req: { ...common, role: "reviewer", agent, candidate: freezeCandidate(ws), ...extra } as RoleRequest };
  };

  it("Claude 최종 인자: 웹 끔·읽기 전용·resume 없음·사본만 추가", () => {
    const { ws, req } = reviewer(claude);
    const input = buildRoleInput(req);
    expect(input).toMatchObject({ cwd: ws.dir, referenceDir: ws.dir, mode: "execute", execution: { role: "reviewer", workspaceDir: ws.dir } });
    expect(input.writable).toBeUndefined();
    expect(input.systemPrompt).toContain(REVIEW_FORMAT);
    const args = buildClaudeArgs(input);
    expect(args).not.toContain("--allowedTools");
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("acceptEdits");
    const dis = args.slice(args.indexOf("--disallowedTools") + 1);
    for (const t of ["Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch", "Task", "Agent"]) expect(dis).toContain(t);
    expect(args[args.indexOf("--add-dir") + 1]).toBe(ws.dir);
    expect(after(args, "--tools")).toBe("Read,Glob,Grep");
    const s = settingsOf(args);
    expect(s.autoMemoryEnabled).toBe(false);
    // 검토자는 사본 안 지침(구현자가 심을 수 있음)도 제외
    for (const p of [join(ws.dir, "CLAUDE.md"), join(ws.dir, "AGENTS.md"), join(ws.dir, "**"), join(dirname(ws.dir), "CLAUDE.md")]) expect(s.claudeMdExcludes).toContain(p);
  });

  it("Codex 최종 인자: web_search disabled·read-only·resume 없음", () => {
    const { req } = reviewer(codex);
    const args = buildCodexArgs(buildRoleInput(req)).join(" ");
    expect(args).toContain('web_search="disabled"');
    expect(args).not.toContain('web_search="live"');
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).not.toContain("workspace-write");
    expect(args).not.toMatch(/\bresume\b/);
    expect(args).toContain(CODEX_REVIEWER_ARGS.join(" "));
  });

  it("resumeId·참고 폴더 지정·로컬 LLM·미고정 후보는 거부", () => {
    expect(() => buildRoleInput(reviewer(claude, { resumeId: "impl-session" }).req)).toThrow(PolicyError);
    expect(() => buildRoleInput(reviewer(claude, { referenceDir: env.src }).req)).toThrow(PolicyError);
    expect(() => buildRoleInput(reviewer({ adapter: "openai-compat" }).req)).toThrow(PolicyError);
    const { req } = reviewer(claude);
    expect(() => buildRoleInput({ ...req, candidate: { ...(req as { candidate: object }).candidate } } as RoleRequest)).toThrow(PolicyError);
  });

  it("고정 뒤 후보가 바뀌면 거부", () => {
    const { ws, req } = reviewer(claude);
    writeFileSync(join(ws.dir, "a.ts"), "export const a = 4;\n");
    expect(() => buildRoleInput(req)).toThrow(StaleApprovalError);
  });
});

describe("어댑터 역할 검사 (정책 밖에서 만든 입력)", () => {
  const ex = { prompt: "p", systemPrompt: "S", cwd: "/w", mode: "execute" as const };
  it.each([
    ["execute인데 execution 없음", { ...ex }],
    ["토론인데 execution", { ...ex, mode: "discuss" as const, execution: { role: "reviewer" as const, workspaceDir: "/w" } }],
    ["토론인데 writable", { ...ex, mode: "discuss" as const, writable: true }],
    ["cwd가 사본이 아님", { ...ex, execution: { role: "reviewer" as const, workspaceDir: "/other" }, referenceDir: "/other" }],
    ["검토자인데 writable", { ...ex, writable: true, execution: { role: "reviewer" as const, workspaceDir: "/w" }, referenceDir: "/w" }],
    ["구현자인데 writable 없음", { ...ex, execution: { role: "implementer" as const, workspaceDir: "/w" } }],
  ])("%s → Claude·Codex 모두 예외", (_n, input) => {
    expect(() => buildClaudeArgs(input)).toThrow();
    expect(() => buildCodexArgs(input)).toThrow();
  });

  it("glob 문자가 든 경로는 지침 제외를 만들 수 없어 거부", () => {
    expect(() => instructionExcludes("/a/b[1]/ws", "reviewer", "/h")).toThrow(/glob/);
    expect(() => instructionExcludes("/a/ws", "reviewer", "/h*")).toThrow(/glob/);
    expect(instructionExcludes("/a/ws", "implementer", "/h", "/cfg")).toEqual(expect.arrayContaining(["/a/CLAUDE.md", "/a/.claude/rules/**", "/AGENTS.md", "/h/.claude/CLAUDE.md", "/cfg/CLAUDE.md"]));
  });
});

describe("실측 스크립트 경계", () => {
  it("server/는 scripts/를 가져오지 않는다 (실측 전용 입력 생성기가 실제 실행에 섞이지 않게)", () => {
    const root = join(import.meta.dirname, "..", "..", "server");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    const bad = files.filter((f) => /from\s+["'][^"']*scripts\//.test(readFileSync(join(root, f), "utf8")));
    expect(bad).toEqual([]);
  });
});

describe("토론 인자 불변", () => {
  const base = { prompt: "p", systemPrompt: "S", mode: "discuss" as const, cwd: "/tmp/ws" };
  it("execution 없으면 웹 검색 그대로", () => {
    expect(buildCodexArgs({ ...base, referenceDir: "/repo" }).join(" ")).toContain('web_search="live"');
    const c = buildClaudeArgs({ ...base, referenceDir: "/repo" });
    expect(c.slice(c.indexOf("--allowedTools"), c.indexOf("--allowedTools") + 3)).toEqual(["--allowedTools", "WebSearch", "WebFetch"]);
    expect(c.slice(c.indexOf("--disallowedTools") + 1, c.indexOf("--disallowedTools") + 5)).toEqual(["Bash", "Edit", "Write", "NotebookEdit"]);
  });
});

describe("parseReview", () => {
  it("심각도·파일:라인·문제", () => {
    const r = parseReview("- [HIGH] src/a.ts:12 - 널 체크 없음\n- [low] b.ts:3 — 이름\n잡담");
    expect(r.findings).toEqual([
      { severity: "high", file: "src/a.ts", line: 12, issue: "널 체크 없음" },
      { severity: "low", file: "b.ts", line: 3, issue: "이름" },
    ]);
    expect(r.unparsed).toEqual(["잡담"]);
    expect(parseReview("- 없음").formatOk).toBe(true);
    expect(parseReview("좋아 보입니다").formatOk).toBe(false);
  });
});
