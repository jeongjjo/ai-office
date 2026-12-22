import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildClaudeArgs } from "../../server/agents/claudeCli.ts";
import { buildCodexArgs } from "../../server/agents/codexCli.ts";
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

describe("구현자", () => {
  it("검증된 사본을 cwd로, 쓰기, 참고 폴더·resume 없음", () => {
    const ws = workspace(env);
    const input = buildRoleInput({ ...common, role: "implementer", agent: claude, workspace: ws });
    expect(input).toMatchObject({ cwd: ws.dir, writable: true, mode: "execute", noWeb: true });
    expect(input.referenceDir).toBeUndefined();
    const args = buildClaudeArgs(input);
    expect(args).toContain("acceptEdits");
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--resume");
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
    expect(input).toMatchObject({ cwd: ws.dir, referenceDir: ws.dir, mode: "discuss", noWeb: true });
    expect(input.writable).toBeUndefined();
    expect(input.systemPrompt).toContain(REVIEW_FORMAT);
    const args = buildClaudeArgs(input);
    expect(args).not.toContain("--allowedTools");
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("acceptEdits");
    const dis = args.slice(args.indexOf("--disallowedTools") + 1);
    for (const t of ["Bash", "Edit", "Write", "NotebookEdit", "WebSearch", "WebFetch", "Task", "Agent"]) expect(dis).toContain(t);
    expect(args[args.indexOf("--add-dir") + 1]).toBe(ws.dir);
  });

  it("Codex 최종 인자: web_search disabled·read-only·resume 없음", () => {
    const { req } = reviewer(codex);
    const args = buildCodexArgs(buildRoleInput(req)).join(" ");
    expect(args).toContain('web_search="disabled"');
    expect(args).not.toContain('web_search="live"');
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).not.toContain("workspace-write");
    expect(args).not.toMatch(/\bresume\b/);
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

describe("토론 인자 불변", () => {
  const base = { prompt: "p", systemPrompt: "S", mode: "discuss" as const, cwd: "/tmp/ws" };
  it("noWeb 없으면 웹 검색 그대로", () => {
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
