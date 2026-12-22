import { isUnlimited } from "./consensus.ts";
import type { Participant, Role } from "../types.ts";
import { interleave, type Directive, type DirectiveEntry, type Followup } from "./history.ts";

export const CONVERGE_MARKER = "[마지막 라운드: 수렴]";
/** 결론 프롬프트는 항상 이 문장으로 시작한다 (데모 어댑터 등이 결론 요청을 판별하는 기준) */
export const SUMMARY_PROMPT_PREFIX = "토론이 끝났다.";
export const isSummaryPrompt = (prompt: string) => prompt.startsWith(SUMMARY_PROMPT_PREFIX);
export const SUMMARY_SECTIONS = ["## 결론 요약", "## 근거", "## 남은 이견", "## 다음 액션"] as const;

const ROLE_NAMES: Record<Role, string> = { proposer: "제안자", critic: "비판자", free: "자유 토론자" };

const ROLE_DESCRIPTIONS: Record<Role, string> = {
  proposer: "주제에 대한 구체적인 안을 제시하고, 지적을 받으면 근거를 들어 반박하거나 안을 보완한다.",
  critic: "다른 참가자의 안에서 약점·누락·반례·비용을 찾아 구체적으로 지적하고 대안을 제시한다. 쉽게 동의하지 않는다.",
  free: "자기 입장을 내는 동시에 다른 참가자의 의견을 평가한다. 동의할 점과 동의하지 않을 점을 분명히 나눈다.",
};

const ROUND_INSTRUCTIONS: Record<Role, { first: string; middle: string }> = {
  proposer: { first: "주제에 대한 초안을 제시해.", middle: "받은 지적을 반영해 안을 보완하거나, 동의하지 않는 지적은 근거를 들어 반박해." },
  critic: { first: "제시된 안의 약점·누락·반례를 지적해. 아직 안이 없다면 핵심 쟁점부터 짚어.", middle: "남은 쟁점에 집중해서 다시 검증해. 해결된 지적은 반복하지 마." },
  free: { first: "자기 입장을 제시하고, 앞선 의견이 있다면 평가해.", middle: "다른 의견을 평가하고 자기 입장을 보완해." },
};

type Msg = { label: string; role: Role; text: string };
type TranscriptMsg = Msg & { round: number };
const isDirective = (m: object): m is DirectiveEntry => "directive" in m;

export const DIRECTIVE_PREFIX = "📣 사용자 지시:";
const DIRECTIVE_INSTRUCTION = "사용자 지시를 우선 반영해. 지시와 네 역할이 충돌하면 지시를 따르되 이유를 밝혀.";
const directiveLine = (text: string) => `---\n${DIRECTIVE_PREFIX} ${text}`;

export function buildSystemPrompt(p: Participant, topic: string, all: Participant[], referenceDir?: string): string {
  const others = all.filter((o) => o.slotId !== p.slotId).map((o) => `- ${o.label} (${ROLE_NAMES[o.role]})`).join("\n");
  return [
    `너는 여러 AI가 참여하는 토론의 참가자 "${p.label}"이고 역할은 ${ROLE_NAMES[p.role]}다.`,
    `역할: ${ROLE_DESCRIPTIONS[p.role]}`,
    `토론 주제: ${topic}`,
    `다른 참가자:\n${others}`,
    "규칙:",
    "- 한 번 발언은 400단어 이내, 한국어, 마크다운 사용 가능.",
    "- 표는 앞뒤에 빈 줄을 두고 GFM 형식으로 작성해라. 머리글 바로 아래 각 열에 ---를 넣고 모든 행의 열 수를 맞춰라. 각 행은 한 줄로 쓰고 셀 안의 |는 \\|로 이스케이프해라.",
    "- 필요하면 웹 검색으로 근거를 찾고 출처를 밝혀라.",
    ...(referenceDir
      ? [
          `- 참고 폴더 ${referenceDir} 의 파일은 근거로 읽어도 된다(읽기 전용). 근거 파일은 \`상대경로:라인\` 또는 \`상대경로:시작-끝\` 형식으로 백틱 안에 적어라.`,
          "- 참고 폴더와 작업 폴더 밖의 파일은 절대 읽지 마라. 어떤 파일도 만들거나 수정하지 마라.",
        ]
      : ["- 작업 폴더 밖의 파일은 절대 읽지 마라. 파일을 만들거나 수정하지 마라."]),
    "- 인사말이나 자기소개 없이 바로 본론으로.",
  ].join("\n");
}

const AGREEMENT_INSTRUCTION =
  "발언 맨 마지막 줄에 지금 결론을 내도 될 만큼 합의됐으면 [합의: 예], 아니면 [합의: 아니오 - 남은 핵심 쟁점 한 줄]을 써라.";
/** 합의 모드 턴 프롬프트인지 (데모 어댑터가 합의 표시를 붙일지 판별) */
export const isConsensusPrompt = (prompt: string) => prompt.includes(AGREEMENT_INSTRUCTION);
const CRITIC_AGREEMENT_INSTRUCTION = "비판자라도 남은 쟁점이 결론을 바꿀 정도가 아니면 [합의: 예]로 답해라.";

/** 진행 방식: 합의 모드 / 라운드마다 확인 (동시 지정 불가) */
type Pace = { untilConsensus?: boolean; confirmEachRound?: boolean };
export const CONFIRM_LABEL = "라운드마다 확인";

function roundInstruction(role: Role, round: number, total: number, { untilConsensus = false, confirmEachRound = false }: Pace = {}): string {
  let base = round === 1 ? ROUND_INSTRUCTIONS[role].first : ROUND_INSTRUCTIONS[role].middle;
  // 라운드마다 확인: 언제 끝날지 사용자가 정하므로 마지막 라운드 수렴 지시를 넣지 않는다
  if (confirmEachRound) return base;
  if (untilConsensus) base += `\n${AGREEMENT_INSTRUCTION}${role === "critic" ? `\n${CRITIC_AGREEMENT_INSTRUCTION}` : ""}`;
  if (round < total) return base;
  return `${base}\n${CONVERGE_MARKER} 이번이 마지막 발언이다. 합의된 점과 남은 이견을 명시해서 정리해.`;
}

function roundHeader(followup: boolean, round: number, total: number, { untilConsensus = false, confirmEachRound = false }: Pace = {}): string {
  // 무제한·라운드마다 확인은 숨은 상한을 알리지 않는다 (상한을 알면 그 전에 끝내려고 서두를 수 있음)
  const counter = confirmEachRound ? `${round} · ${CONFIRM_LABEL}` : !untilConsensus ? `${round}/${total}` : isUnlimited(true, total) ? `${round} · 합의할 때까지` : `${round} · 합의할 때까지 (최대 ${total})`;
  return followup ? `[후속 질문 · 라운드 ${counter}]` : `[라운드 ${counter}]`;
}

const divider = (question: string) => `---\n💬 후속 질문: ${question}`;

/** 발언 목록. earlier(내가 못 본 이전 후속 질문)가 있으면 해당 라운드 발언 앞에 구분선으로 끼운다 */
function formatMessages(msgs: ((Msg & { round?: number }) | DirectiveEntry)[], earlier: Followup[] = []): string {
  const pending = [...earlier].sort((a, b) => a.startRound - b.startRound);
  const out: string[] = [];
  for (const m of msgs) {
    while (pending.length && m.round !== undefined && pending[0].startRound <= m.round) out.push(divider(pending.shift()!.question));
    out.push(isDirective(m) ? directiveLine(m.directive) : `### ${m.label} (${ROLE_NAMES[m.role]})\n${m.text}`);
  }
  for (const f of pending) out.push(divider(f.question));
  return out.join("\n\n");
}

export function buildTurnPrompt(args: {
  /** 지시 항목은 발언 사이 위치 그대로 (runSession이 interleave로 만든다) */
  participant: Participant; round: number; totalRounds: number; topic: string; newMessages: ((Msg & { round?: number }) | DirectiveEntry)[];
  /** 합의 모드: totalRounds는 상한 */
  untilConsensus?: boolean;
  /** 라운드마다 확인: 상한·수렴 지시 없이 라운드 머리에 표시 */
  confirmEachRound?: boolean;
  /** earlier: 내가 발언하지 못한 사이에 시작된 이전 후속 질문(중지 등으로 못 받은 것) */
  followup?: { question: string; previousResult?: string; earlier?: Followup[] };
}): string {
  const { followup } = args;
  const parts = [roundHeader(!!followup, args.round, args.totalRounds, args)];
  if (followup) {
    parts.push(`사용자가 지금까지의 토론과 결론을 보고 후속 질문을 했다. 이 질문을 중심으로 토론을 이어가.\n후속 질문: ${followup.question}`);
    if (followup.previousResult) parts.push(`직전 결론:\n\n${followup.previousResult}`);
  }
  const earlier = followup?.earlier ?? [];
  if (args.newMessages.length || earlier.length) {
    parts.push(`직전 내 발언 이후 진행된 내용(다른 참가자 발언${earlier.length ? "과 그사이 있었던 이전 후속 질문" : ""}):\n\n${formatMessages(args.newMessages, earlier)}`);
  }
  else if (args.round === 1 && !followup) parts.push(`주제: ${args.topic}\n네가 첫 발언자다.`);
  if (args.newMessages.some(isDirective)) parts.push(DIRECTIVE_INSTRUCTION);
  parts.push(`지시: ${roundInstruction(args.participant.role, args.round, args.totalRounds, args)}`);
  return parts.join("\n\n");
}

/** 독립 1라운드 지시: 상대 안이 아직 없으므로 "제시된 안"을 전제하지 않는다 */
const INDEPENDENT_INSTRUCTIONS: Record<Role, string> = {
  proposer: "주제에 대한 초안을 제시해.",
  critic: "주제의 핵심 쟁점·위험·반례를 짚고, 네가 보는 대안을 제시해.",
  free: "주제에 대한 자기 입장을 근거와 함께 제시해.",
};
export const INDEPENDENT_NOTICE = "다른 참가자도 지금 같은 주제에 따로 답하고 있다. 서로의 답은 다음 라운드에 공개된다.";

/**
 * 독립 1라운드 프롬프트. 다른 참가자 발언은 넣지 않는다(재시도·resume 폴백도 이 프롬프트를 쓴다).
 * 합의 표시·수렴 지시도 넣지 않는다: 서로 못 본 상태의 합의는 의미가 없다.
 */
export function buildIndependentPrompt(args: { participant: Participant; totalRounds: number; topic: string; untilConsensus?: boolean; confirmEachRound?: boolean }): string {
  const head = roundHeader(false, 1, args.totalRounds, args).replace(/\]$/, " · 독립 답변]");
  return [
    head,
    `주제: ${args.topic}`,
    `${INDEPENDENT_NOTICE} 다른 참가자의 의견을 추측해 반박하지 말고 네 판단을 내라.`,
    `지시: ${INDEPENDENT_INSTRUCTIONS[args.participant.role]}`,
  ].join("\n\n");
}

/** 전체 기록. directives가 있으면 위치(position)대로 발언 사이에 구분선으로 끼운다 */
function formatTranscript(t: TranscriptMsg[], followups: Followup[] = [], directives: Directive[] = []): string {
  const pending = [...followups].sort((a, b) => a.startRound - b.startRound);
  const out: string[] = [];
  for (const m of interleave(t, directives)) {
    while (pending.length && pending[0].startRound <= m.round) out.push(divider(pending.shift()!.question));
    out.push(isDirective(m) ? directiveLine(m.directive) : `### R${m.round} · ${m.label} (${ROLE_NAMES[m.role]})\n${m.text}`);
  }
  for (const f of pending) out.push(divider(f.question));
  return out.join("\n\n");
}

export function buildFallbackPrompt(args: {
  participant: Participant; round: number; totalRounds: number; topic: string; transcript: TranscriptMsg[];
  followups?: Followup[]; previousResult?: string; untilConsensus?: boolean; confirmEachRound?: boolean; directives?: Directive[];
}): string {
  const head = roundHeader(!!args.followups?.length, args.round, args.totalRounds, args);
  return [
    `${head} (이전 대화 세션을 이어갈 수 없어 전체 기록을 다시 전달한다)`,
    `주제: ${args.topic}`,
    `지금까지의 전체 토론:\n\n${formatTranscript(args.transcript, args.followups, args.directives)}`,
    ...(args.previousResult ? [`직전 결론:\n\n${args.previousResult}`] : []),
    `지시: ${roundInstruction(args.participant.role, args.round, args.totalRounds, args)}`,
  ].join("\n\n");
}

export function buildSummaryPrompt(args: {
  topic: string; transcript: TranscriptMsg[]; followups?: Followup[]; previousResult?: string; directives?: Directive[];
}): string {
  const followups = args.followups ?? [];
  const directives = args.directives ?? [];
  // 지시 목록은 아직 결론에 반영되지 않은 것만 (결론이 난 구간 지시는 기록 속 구분선으로만 남는다)
  const pendingDirectives = directives.filter((d) => !d.concluded);
  const cumulative = followups.length > 0;
  return [
    cumulative
      ? "토론이 끝났다. 원 주제와 모든 후속 질문을 반영해 최신 결론 전체를 다시 작성해. 직전 결론에서 여전히 유효한 내용은 빠뜨리지 말고, 후속 토론으로 바뀐 점을 반영해. 특정 참가자 편을 들지 말고 공정하게 정리해."
      : "토론이 끝났다. 아래 전체 토론을 바탕으로 최종 결론 글을 작성해. 특정 참가자 편을 들지 말고 공정하게 정리해.",
    `주제: ${args.topic}`,
    ...(cumulative ? [`후속 질문 (순서대로):\n${followups.map((f, i) => `${i + 1}. ${f.question}`).join("\n")}`] : []),
    ...(cumulative && args.previousResult ? [`직전 결론:\n\n${args.previousResult}`] : []),
    ...(pendingDirectives.length ? [`사용자 지시 (순서대로):\n${pendingDirectives.map((d, i) => `${i + 1}. ${d.text}`).join("\n")}\n결론에 각 지시를 반영해.`] : []),
    `전체 토론:\n\n${formatTranscript(args.transcript, followups, directives)}`,
    `반드시 아래 네 섹션 헤더를 그대로 사용해 마크다운으로 작성해:\n${SUMMARY_SECTIONS.join("\n")}`,
  ].join("\n\n");
}
