export type Role = "proposer" | "critic" | "free";
export type Mode = "discuss" | "execute";

export type AdapterKind = "claude-cli" | "codex-cli" | "openai-compat";

/** 어댑터 상태. ok가 아니면 hint에 사용자가 할 일(설치·로그인 명령 등)을 담는다. */
export type AgentStatus =
  | { state: "ok" }
  | { state: "missing" | "auth" | "unreachable" | "no_model" | "error"; hint: string };

export interface AgentCapabilities {
  readFiles: boolean; // 참고 폴더를 읽을 수 있는지 (HTTP 모델은 파일을 못 읽는다)
}

interface AgentBase {
  id: string;
  displayName: string;
  color: string;
  avatar: string;
  builtin?: boolean; // 저장소 agents.json 출신 → 수정·숨김 불가
  hidden?: boolean; // 삭제 대신 숨김 (기존 세션 표시 보존)
}

export type AgentConfig = AgentBase &
  ({ adapter: "claude-cli" | "codex-cli"; model?: string } | { adapter: "openai-compat"; baseUrl: string; model: string });

/** 도구 사용 기록 종류: read 파일 읽기, search 파일 검색(Grep·Glob), command 셸 명령, web 웹 검색·읽기 */
export type ToolKind = "read" | "search" | "command" | "web" | "other";

/** 도구 대상(경로·명령·검색어) 최대 길이: 기록 파일 크기를 묶어 둔다 */
export const TOOL_TARGET_MAX = 500;
export const clipTarget = (s: string): string => (s.length > TOOL_TARGET_MAX ? `${s.slice(0, TOOL_TARGET_MAX - 1)}…` : s);

export type AgentEvent =
  | { type: "status"; state: "thinking" | "tool"; detail?: string }
  // 도구 사용 기록 (화면 표시용). 기록을 못 읽어도 턴은 실패시키지 않는다 → tool_notice로 안내만
  | { type: "tool_start"; callId: string; kind: ToolKind; target: string }
  // ok 없음 = 끝났지만 결과 미확인 (명령별 종료 코드를 확실히 짝지을 수 없을 때)
  | { type: "tool_end"; callId: string; ok?: boolean; exitCode?: number }
  | { type: "tool_notice"; message: string }
  | { type: "text_delta"; text: string }
  | { type: "final"; text: string; resumeId?: string }
  // fatal: 재시도해도 소용없는 실패(격리 차단 등) → resume 폴백 재시도 없이 바로 실패로 끝낸다
  | { type: "error"; message: string; fatal?: true };

/** 구독 한도 창 하나. usedPercent 0~100, resetsAt 유닉스 초 */
export interface UsageWindow { label: string; usedPercent: number; resetsAt?: number }
/** CLI 출력에서 마지막으로 받은 한도. at = 받은 시각(ms) */
export interface UsageLimits { windows: UsageWindow[]; at: number }

/** GET /api/agents 항목 (웹도 사용). usage: CLI가 한 번 돈 뒤에만 있다 */
export type AgentInfo = AgentConfig & { available: boolean; status: AgentStatus; capabilities: AgentCapabilities; usage?: UsageLimits };

export interface AgentRunInput {
  prompt: string;
  systemPrompt: string;
  cwd: string;
  resumeId?: string;
  threadScope?: string; // 세션 id: 로컬 LLM 대화 기록을 세션별 폴더에 둔다 (삭제 때 폴더째 지움)
  referenceDir?: string; // 읽기 전용 참고 폴더 (절대경로)
  writable?: boolean; // 구현자: cwd(복사본)에만 쓰기, 네트워크 차단
  /** 실행 모드 역할 (mode "execute"면 필수). 어댑터가 역할별 인자(허용 도구·지침 격리·웹 차단)를 만든다. execution/policy.ts가 채운다 */
  execution?: { role: "implementer" | "reviewer"; workspaceDir: string };
  onRawLine?: (line: unknown) => void; // 매핑 전 CLI 원본 JSONL (권한 실측이 명령 원문을 보려고 씀)
  mode: Mode;
  signal: AbortSignal;
}

export interface AgentAdapter {
  id: string;
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
  /** 설치·로그인·연결 상태 확인. 모델 사용량이 들면 안 된다. */
  checkStatus(): Promise<AgentStatus>;
}

export interface Participant {
  slotId: string;
  agentId: string;
  role: Role;
  label: string;
}

export type Agreement = { agreed: boolean; issue?: string };

/** awaiting_approval: 실행 모드 계획 승인 대기 (실행 자리를 놓은 영속 상태, 재시작해도 유지) */
export type SessionStatus = "running" | "done" | "failed" | "stopped" | "interrupted" | "awaiting_approval";

/** 실행 모드 단계 (server/execution/approval.ts ExecState와 같은 값) */
export type ExecPhase = "planning" | "plan_approval" | "preparing" | "implementing" | "reviewing" | "fixing" | "apply_approval" | "discarded" | "failed";
export interface ExecFile { path: string; type: "added" | "modified" | "deleted"; diff: string; outOfPlan: boolean }

export type SessionEvent =
  /** independentFirst: 1라운드는 서로 안 보고 각자 답한다 (동시 실행 상한 안에서 병렬) */
  /** confirmEachRound: 라운드마다 멈춰 사용자 선택을 기다린다 (rounds = 숨은 상한 50, untilConsensus와 함께 쓰지 않음) */
  | { type: "session_start"; topic: string; participants: Participant[]; rounds: number; referenceDir?: string; untilConsensus?: true; independentFirst?: true; confirmEachRound?: true; mode?: "execute" }
  // ---- 실행 모드 (발언은 turn_start·turn_end 재사용: 라운드 1 계획, 2 구현, 3 검토) ----
  | { type: "phase"; phase: ExecPhase }
  | { type: "plan_ready"; planHash: string; baselineHash: string; fileCount: number; byteCount: number; excluded: { path: string; reason: string }[]; missingSections: string[]; expectedFiles: string[] }
  | { type: "approved"; planHash: string; baselineHash: string }
  | { type: "workspace_ready"; candidate: string; fileCount: number }
  | { type: "changes_ready"; candidate: string; changesHash: string; added: number; modified: number; deleted: number; outOfPlan: string[]; partial?: true; sourceWarning?: string }
  /** ok false = 검토 실패 ("리뷰 없음"으로 표시). partial = diff가 검토 상한에서 잘려 전체를 못 봄 */
  | { type: "review_end"; candidate: string; changesHash: string; ok: boolean; text?: string; partial?: true }
  /** 원본 적용 끝 (P3). ok false = 쓰는 중 멈춤 (원본 일부가 바뀌었을 수 있음, path = 멈춘 파일). 사전 충돌은 기록하지 않는다(쓰기 0회) */
  | { type: "apply_end"; candidate: string; changesHash: string; ok: boolean; applied?: number; skipped?: number; error?: string; path?: string }
  /** 되돌리기 끝. kept = 적용 뒤 바뀌어 그대로 둔 파일, baselineTampered = 기준 스냅샷이 손상돼 복원하지 않은 파일 */
  | { type: "revert_end"; candidate: string; restored: number; kept: { path: string; reason: string }[]; baselineTampered: string[] }
  /** 테스트 실행 시작 (P3 PR2b). 세션 상태는 done 그대로 append(reopen 안 함): running이면 재시작 때 interrupted가 돼 적용이 막힌다 */
  | { type: "checks_start"; runId: string; candidate: string; changesHash: string; checkHash: string; script: "typecheck" | "test" }
  /** 테스트 실행 끝. finishRequested(done, [checks_end])로 session_end와 같은 쓰기. cleanupOk false = 자손 정리 실패(passed여도 통과로 안 침). policyHint = 실패 출력에 격리 정책 차단 문구 */
  | { type: "checks_end"; runId: string; candidate: string; changesHash: string; checkHash: string; script: "typecheck" | "test"; outcome: "passed" | "failed" | "timeout" | "output_limit" | "unavailable" | "stopped" | "interrupted" | "signaled"; exitCode?: number; signal?: string; durationMs: number; outputBytes: number; truncated: boolean; baselineChanged: string[]; cleanupOk: boolean; detail?: string; policyHint?: true }
  /** 수정 1회 시작 (P3 PR3): 후보 a의 테스트 실패를 b에서 고친다. 세션 상태는 done 그대로. 세션당 한 번(결과와 무관) */
  | { type: "fix_start"; candidate: "b"; from: "a"; fromChangesHash: string; scripts: ("typecheck" | "test")[]; runIds: string[]; policyHint: boolean }
  /** 수정 끝. done = b 고정·재검토까지 (검토 실패여도 done). changesHash = 고정한 b */
  | { type: "fix_end"; candidate: "b"; outcome: "done" | "failed" | "stopped" | "interrupted"; changesHash?: string; error?: string }
  | { type: "turn_start"; slotId: string; agentId: string; round: number; role: Role }
  | { type: "status"; slotId: string; state: "thinking" | "tool"; detail?: string }
  | { type: "tool_start"; slotId: string; callId: string; kind: ToolKind; target: string }
  | { type: "tool_end"; slotId: string; callId: string; ok?: boolean; exitCode?: number }
  | { type: "tool_notice"; slotId: string; message: string }
  | { type: "text_delta"; slotId: string; text: string; replace?: boolean } // replace: 재접속 복원용 전체 텍스트
  | { type: "turn_end"; slotId: string; round: number; text: string; agreement?: Agreement } // agreement: 합의 모드에서만
  /** 결론으로 넘어가는 이유 (숫자 모드 정상 종료는 기록하지 않음) */
  | { type: "rounds_end"; reason: "consensus" | "max" | "user"; round: number }
  | { type: "summary_start"; slotId: string }
  | { type: "followup_start"; question: string; rounds: number; startRound: number; untilConsensus?: true; confirmEachRound?: true }
  /** 라운드마다 확인: 라운드가 끝나 사용자 선택을 기다림 (session_end 아님, 세션은 running) / 계속을 골라 다음 라운드로 */
  | { type: "round_pause"; round: number }
  | { type: "round_resume"; round: number }
  /** 진행 중 사용자 지시: 순차 턴 직전·결론 직전에 저장된다. round = 반영될 라운드(결론 시점이면 마지막 라운드). 위치는 앞선 turn_end 수로 복원 */
  | { type: "directive"; text: string; round: number }
  /** 실패·중단 세션 재시도: resume = 끊긴 발언부터, conclude = 여기까지로 결론 */
  | { type: "retry_start"; round: number; mode: "resume" | "conclude" }
  | { type: "session_end"; status: SessionStatus; result?: string }
  | { type: "error"; slotId?: string; message: string };

export type StoredEvent = SessionEvent & { seq: number; ts: string };

/** 세션 시작 때 고정한 참고 폴더 실경로·식별자. 근거 링크가 이것과 다른 폴더를 읽지 않게 한다 (옛 세션엔 없음) */
export interface ReferencePin {
  realPath: string;
  dev: number;
  ino: number;
}

export interface SessionMeta {
  id: string;
  topic: string;
  participants: Participant[];
  rounds: number; // 합의 모드면 상한
  untilConsensus?: boolean;
  confirmEachRound?: boolean; // 라운드마다 확인 (첫 구간 방식)
  independentFirst?: boolean; // 1라운드 독립 답변
  referenceDir?: string;
  referencePin?: ReferencePin;
  resumeIds?: Record<string, string>; // slotId → CLI 세션 id (후속 질문에서 resume)
  archived?: true; // 보관: 사이드바 기본 목록에서 숨김 (해제하면 키 제거)
  deletePending?: true; // 삭제를 시작했지만 끝나지 않음: 파일 일부가 이미 없을 수 있어 다시 삭제만 허용
  mode?: Mode; // 없으면 discuss
  /** 실행 모드: projectDir = 원본 실경로, root = 외부 저장 루트(runs/<id>·workspaces/<id>) */
  // requirement·conclusion: 계획에 쓴 입력 스냅샷 (구현·검토·다시 계획이 같은 입력을 쓴다. 원본 토론이 바뀌거나 지워져도)
  execution?: { projectDir: string; root: string; fromSessionId?: string; requirement?: string; conclusion?: string };
  status: SessionStatus;
  createdAt: string;
  endedAt?: string;
}

/** 근거 링크 패널용 파일 조각. from = lines[0]의 줄 번호(1부터), start·end = 실제 강조 범위(잘린 뒤) */
export interface EvidenceSnippet {
  absPath: string;
  relPath: string;
  totalLines: number;
  from: number;
  lines: string[];
  start?: number;
  end?: number;
}

export interface SessionRecord {
  meta: SessionMeta;
  events: StoredEvent[];
}

export interface CreateSessionInput {
  topic: string;
  participants: { agentId: string; role: Role }[];
  rounds: number;
  untilConsensus?: boolean;
  confirmEachRound?: boolean;
  independentFirst?: boolean;
  referenceDir?: string;
  referencePin?: ReferencePin; // 서버가 referenceDir에서 구한다 (요청 본문 값 무시)
}

export interface FollowupInput {
  question: string;
  rounds: number;
  untilConsensus?: boolean;
  confirmEachRound?: boolean;
}

/** 실행 모드 시작 입력 (서버가 검증한 값. writable은 받지 않는다: 정책이 정한다) */
export interface CreateExecutionInput {
  requirement: string;
  conclusion?: string; // fromSessionId 세션의 마지막 결론
  projectDir: string;
  implementer: string; // agentId
  reviewer: string;
  fromSessionId?: string;
}

/** GET /api/sessions/:id/changes */
export interface ChangesView {
  changesHash: string;
  currentHash?: string; // 지금 사본 재스캔 해시 (사본이 없으면 없음)
  tampered: boolean;
  partial: boolean;
  files: ExecFile[];
  review: { status: "ok" | "partial" | "none" | "invalid" | "unstructured"; text?: string; findings: { severity: string; file: string; line: number; issue: string }[]; unparsed: string[] };
  patchSkipped?: { path: string; reason: string }[]; // changes.patch에 넣지 못한 변경 (옛 기록엔 없음)
  sourceWarning?: string;
  discarded: boolean;
  /** 원본 적용 기록 (P3): 파일별 상태는 journal이 아니라 지금 원본 해시로 판정 (applied = 후보, base = 기준, changed = 둘 다 아님) */
  apply?: { state: "started" | "done" | "reverting" | "reverted"; candidate: string; startedAt: string; files: { path: string; now: "applied" | "base" | "changed" | "unknown" }[] };
}

/** GET /api/sessions/:id/apply/preview: 쓰기 없이 판정한 결과. conflicts가 있으면 적용할 수 없다 */
export interface ApplyPreview {
  changesHash: string;
  conflicts: { path: string; reason: string }[];
  files: { path: string; action: "write" | "delete" | "mkdir" | "rmdir" | "skip"; unreviewed?: true; outOfPlan: boolean }[];
  untested: boolean; // true = 미테스트 확인 필요 (감지한 스크립트가 모두 지금 해시로 통과 + 기준 변경 없음이면 false)
  failedChecks: ("typecheck" | "test")[]; // 최신 결과가 실패 → confirmFailedChecks 필요
}

/** GET /api/sessions/:id/checks/preview (P3 PR2b) */
export interface ChecksPreview {
  scripts: { script: "typecheck" | "test"; body: string; pre?: string; post?: string; checkHash?: string }[];
  deps: { ok: true } | { ok: false; reasons: string[] };
  added: string[];
  baselineChanged: string[];
  latest: Partial<Record<"typecheck" | "test", Extract<SessionEvent, { type: "checks_end" }>>>;
  untested: boolean;
  failedChecks: ("typecheck" | "test")[];
  limits: { timeoutMs: number; outputBytes: number };
  /** 실행할 수 없는 이유 (전역 차단·적용한 세션 등). 있으면 시작 버튼을 끈다 */
  blocked?: string;
  /** 수정 1회 버튼 (a 미리보기에만). scripts = 대상 실패 스크립트, policyHint = 그중 격리 정책 힌트가 있음 */
  fix?: { eligible: boolean; reason?: string; scripts: ("typecheck" | "test")[]; runIds: string[]; policyHint: boolean }; // runIds: POST /fix에 그대로 보낸다
}
