export type Role = "proposer" | "critic" | "free";
export type Mode = "discuss" | "execute";

export interface AgentConfig {
  id: string;
  displayName: string;
  adapter: "claude-cli" | "codex-cli";
  color: string;
  avatar: string;
  model?: string;
}

export type AgentEvent =
  | { type: "status"; state: "thinking" | "tool"; detail?: string }
  | { type: "text_delta"; text: string }
  | { type: "final"; text: string; resumeId?: string }
  | { type: "error"; message: string };

export interface AgentRunInput {
  prompt: string;
  systemPrompt: string;
  cwd: string;
  resumeId?: string;
  referenceDir?: string; // 읽기 전용 참고 폴더 (절대경로)
  writable?: boolean; // 구현자: cwd(복사본)에만 쓰기, 네트워크 차단
  onRawLine?: (line: unknown) => void; // 매핑 전 CLI 원본 JSONL (권한 실측이 명령 원문을 보려고 씀)
  mode: Mode;
  signal: AbortSignal;
}

export interface AgentAdapter {
  id: string;
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
}

export interface Participant {
  slotId: string;
  agentId: string;
  role: Role;
  label: string;
}

export type Agreement = { agreed: boolean; issue?: string };

export type SessionStatus = "running" | "done" | "failed" | "stopped" | "interrupted";

export type SessionEvent =
  | { type: "session_start"; topic: string; participants: Participant[]; rounds: number; referenceDir?: string; untilConsensus?: true }
  | { type: "turn_start"; slotId: string; agentId: string; round: number; role: Role }
  | { type: "status"; slotId: string; state: "thinking" | "tool"; detail?: string }
  | { type: "text_delta"; slotId: string; text: string; replace?: boolean } // replace: 재접속 복원용 전체 텍스트
  | { type: "turn_end"; slotId: string; round: number; text: string; agreement?: Agreement } // agreement: 합의 모드에서만
  /** 결론으로 넘어가는 이유 (숫자 모드 정상 종료는 기록하지 않음) */
  | { type: "rounds_end"; reason: "consensus" | "max" | "user"; round: number }
  | { type: "summary_start"; slotId: string }
  | { type: "followup_start"; question: string; rounds: number; startRound: number; untilConsensus?: true }
  | { type: "session_end"; status: SessionStatus; result?: string }
  | { type: "error"; slotId?: string; message: string };

export type StoredEvent = SessionEvent & { seq: number; ts: string };

export interface SessionMeta {
  id: string;
  topic: string;
  participants: Participant[];
  rounds: number; // 합의 모드면 상한
  untilConsensus?: boolean;
  referenceDir?: string;
  resumeIds?: Record<string, string>; // slotId → CLI 세션 id (후속 질문에서 resume)
  status: SessionStatus;
  createdAt: string;
  endedAt?: string;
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
  referenceDir?: string;
}

export interface FollowupInput {
  question: string;
  rounds: number;
  untilConsensus?: boolean;
}
