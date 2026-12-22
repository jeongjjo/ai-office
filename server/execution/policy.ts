/**
 * 실행 모드 역할 → CLI 입력. 실행 역할의 AgentRunInput은 여기서만 만든다(HTTP 요청은 writable을 고를 수 없다).
 * 정책 위반 조합은 입력을 돌려주지 않고 예외: CLI를 띄우기 전에 막는다. 타입이 막아도 런타임에 다시 검사한다(외부 입력·JSON 경유 대비).
 * - 구현자: Claude CLI만(Codex 구현자는 범위 밖), VerifiedWorkspace만, 참고 폴더 없음, resume 없음.
 * - 검토자: 고정 후보(FrozenCandidate)만, 고정 뒤 바뀌었으면 거부, resume 없음(구현자 세션을 잇지 않는 새 세션).
 * 두 역할 모두 mode "execute" + execution: 어댑터가 역할별 허용 도구·지침 격리·웹 차단을 만든다(빠지면 어댑터가 예외).
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { AdapterKind, AgentRunInput } from "../types.ts";
import { freezeCandidate, isFrozenCandidate, type FrozenCandidate } from "./changes.ts";
import { StaleApprovalError, WORKSPACE_MARKER } from "./manifest.ts";
import { resolveStorageRoot, within } from "./storage.ts";
import { isVerifiedWorkspace, type VerifiedWorkspace, type WorkspaceMarker } from "./workspace.ts";

export class PolicyError extends Error {}

interface Common {
  agent: { adapter: AdapterKind };
  prompt: string;
  systemPrompt: string;
  signal: AbortSignal;
  /** 받지 않는다: 있으면 거부 (다른 역할·후보 세션 재사용 방지) */
  resumeId?: unknown;
  /** 받지 않는다: 검토자 참고 폴더는 정책이 정한다, 구현자는 참고 폴더 금지 (acceptEdits가 --add-dir 폴더 편집까지 승인) */
  referenceDir?: unknown;
}
export type RoleRequest =
  | (Common & { role: "implementer"; workspace: VerifiedWorkspace })
  | (Common & { role: "reviewer"; candidate: FrozenCandidate });

/** 사본이 지금도 정책을 지키는지: 등록된 객체, 소유 표시, 실경로 그대로, 원본·comm과 안 겹침 */
function checkWorkspace(ws: unknown): VerifiedWorkspace {
  if (!isVerifiedWorkspace(ws)) throw new PolicyError("prepareWorkspace가 만든 작업 사본이 아니다");
  const markerPath = join(ws.dir, WORKSPACE_MARKER);
  let marker: WorkspaceMarker;
  try {
    if (!lstatSync(markerPath).isFile()) throw new Error("일반 파일 아님");
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch (e) {
    throw new PolicyError(`작업 사본에 comm 소유 표시가 없다: ${markerPath} (${(e as Error).message})`);
  }
  if (marker.id !== ws.id || marker.candidate !== ws.candidate) throw new PolicyError("소유 표시가 이 작업 사본의 것이 아니다");
  if (realpathSync(ws.dir) !== ws.dir) throw new PolicyError(`작업 사본 경로가 바뀌었다: ${ws.dir}`);
  const src = realpathSync(ws.source);
  if (within(src, ws.dir) || within(ws.dir, src)) throw new PolicyError(`작업 사본이 원본과 겹친다: ${ws.dir}`);
  resolveStorageRoot({ root: ws.root }, src);
  return ws;
}

export function buildRoleInput(req: RoleRequest): AgentRunInput {
  if (req.resumeId !== undefined) throw new PolicyError(`${req.role}는 이전 세션을 이어받지 않는다 (resumeId 거부)`);
  if (req.referenceDir !== undefined) throw new PolicyError(`${req.role}에게 참고 폴더를 줄 수 없다`);
  const base = { prompt: req.prompt, signal: req.signal, mode: "execute" as const };
  if (req.role === "implementer") {
    // 구현자 권한 실측(scripts/probe-perms.ts)을 통과한 조합만. Codex 구현자는 이번 범위 밖
    if (req.agent.adapter !== "claude-cli") throw new PolicyError(`구현자로 쓸 수 없는 어댑터: ${req.agent.adapter}`);
    const ws = checkWorkspace(req.workspace);
    return { ...base, systemPrompt: req.systemPrompt, cwd: ws.dir, writable: true, execution: { role: "implementer", workspaceDir: ws.dir } };
  }
  if (req.role === "reviewer") {
    if (req.agent.adapter !== "claude-cli" && req.agent.adapter !== "codex-cli") throw new PolicyError(`파일을 읽을 수 없는 어댑터: ${req.agent.adapter}`);
    if (!isFrozenCandidate(req.candidate)) throw new PolicyError("freezeCandidate가 고정한 후보가 아니다");
    const ws = checkWorkspace(req.candidate.ws);
    if (freezeCandidate(ws).changesHash !== req.candidate.changesHash) throw new StaleApprovalError("고정 이후 후보가 바뀌었다");
    return { ...base, systemPrompt: `${req.systemPrompt}\n\n${REVIEW_FORMAT}`, cwd: ws.dir, referenceDir: ws.dir, execution: { role: "reviewer", workspaceDir: ws.dir } };
  }
  throw new PolicyError(`알 수 없는 역할: ${(req as { role: unknown }).role}`);
}

// ---- 검토 출력 계약 ----

export const REVIEW_FORMAT = [
  "## 검토 결과 형식 (반드시 지킬 것)",
  "지적마다 한 줄, 다른 줄은 쓰지 않는다:",
  "- [high|medium|low] 상대경로:줄번호 - 문제 설명",
  "지적이 없으면 다음 한 줄만 쓴다:",
  "- 없음",
].join("\n");

export type Severity = "high" | "medium" | "low";
export interface ReviewFinding { severity: Severity; file: string; line: number; issue: string }

const FINDING = /^\s*[-*]\s*\[(high|medium|low)\]\s+(\S+?):(\d+)\s+[-—:]\s+(.+?)\s*$/i;

/** formatOk = 지적이 하나라도 있거나 "없음" 줄이 있음. 형식 밖 줄은 버리지 않고 unparsed로 돌려준다(화면이 원문과 같이 보여 줌) */
export function parseReview(text: string): { findings: ReviewFinding[]; unparsed: string[]; formatOk: boolean } {
  const findings: ReviewFinding[] = [];
  const unparsed: string[] = [];
  let none = false;
  for (const line of text.split("\n")) {
    const m = FINDING.exec(line);
    if (m) findings.push({ severity: m[1]!.toLowerCase() as Severity, file: m[2]!, line: Number(m[3]), issue: m[4]! });
    else if (/^\s*[-*]\s*없음\s*$/.test(line)) none = true;
    else if (line.trim()) unparsed.push(line);
  }
  return { findings, unparsed, formatOk: findings.length > 0 || none };
}
