import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import type { AgentAdapter, AgentConfig } from "../types.ts";
import { ClaudeCliAgent } from "./claudeCli.ts";
import { CodexCliAgent } from "./codexCli.ts";

const ADAPTER_COMMANDS: Record<string, string> = { "claude-cli": "claude", "codex-cli": "codex" };

export function loadAgentConfigs(path: string): AgentConfig[] {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(raw)) throw new Error("agents.json은 배열이어야 합니다");
  const seen = new Set<string>();
  return raw.map((c: any, i: number) => {
    for (const k of ["id", "displayName", "color", "avatar"]) {
      if (typeof c?.[k] !== "string" || !c[k]) throw new Error(`agents.json[${i}].${k} 누락`);
    }
    if (!(c.adapter in ADAPTER_COMMANDS)) throw new Error(`agents.json[${i}].adapter 알 수 없음: ${c.adapter}`);
    if (seen.has(c.id)) throw new Error(`agents.json id 중복: ${c.id}`);
    seen.add(c.id);
    return { id: c.id, displayName: c.displayName, adapter: c.adapter, color: c.color, avatar: c.avatar, model: c.model };
  });
}

export function createAdapter(cfg: AgentConfig): AgentAdapter {
  switch (cfg.adapter) {
    case "claude-cli":
      return new ClaudeCliAgent(cfg.id, cfg.model);
    case "codex-cli":
      return new CodexCliAgent(cfg.id, cfg.model);
    default:
      throw new Error(`지원하지 않는 adapter: ${cfg.adapter}`);
  }
}

/** `<cmd> --version` 성공 여부로 CLI 설치를 확인한다. */
export async function checkAvailability(cfgs: AgentConfig[]): Promise<Record<string, boolean>> {
  const check = (cmd: string) =>
    new Promise<boolean>((resolve) => {
      const p = spawn(cmd, ["--version"], { stdio: "ignore" });
      p.on("error", () => resolve(false));
      p.on("close", (code) => resolve(code === 0));
    });
  const entries = await Promise.all(cfgs.map(async (c) => [c.id, await check(ADAPTER_COMMANDS[c.adapter])] as const));
  return Object.fromEntries(entries);
}
