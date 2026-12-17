import type { Participant, Role } from "../types.ts";

export const CONVERGE_MARKER = "[마지막 라운드: 수렴]";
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

export function buildSystemPrompt(p: Participant, topic: string, all: Participant[], referenceDir?: string): string {
  const others = all.filter((o) => o.slotId !== p.slotId).map((o) => `- ${o.label} (${ROLE_NAMES[o.role]})`).join("\n");
  return [
    `너는 여러 AI가 참여하는 토론의 참가자 "${p.label}"이고 역할은 ${ROLE_NAMES[p.role]}다.`,
    `역할: ${ROLE_DESCRIPTIONS[p.role]}`,
    `토론 주제: ${topic}`,
    `다른 참가자:\n${others}`,
    "규칙:",
    "- 한 번 발언은 400단어 이내, 한국어, 마크다운 사용 가능.",
    "- 필요하면 웹 검색으로 근거를 찾고 출처를 밝혀라.",
    ...(referenceDir
      ? [
          `- 참고 폴더 ${referenceDir} 의 파일은 근거로 읽어도 된다(읽기 전용). 주장할 때 파일 경로를 밝혀라.`,
          "- 참고 폴더와 작업 폴더 밖의 파일은 절대 읽지 마라. 어떤 파일도 만들거나 수정하지 마라.",
        ]
      : ["- 작업 폴더 밖의 파일은 절대 읽지 마라. 파일을 만들거나 수정하지 마라."]),
    "- 인사말이나 자기소개 없이 바로 본론으로.",
  ].join("\n");
}

function roundInstruction(role: Role, round: number, total: number): string {
  const base = round === 1 ? ROUND_INSTRUCTIONS[role].first : ROUND_INSTRUCTIONS[role].middle;
  if (round < total) return base;
  return `${base}\n${CONVERGE_MARKER} 이번이 마지막 발언이다. 합의된 점과 남은 이견을 명시해서 정리해.`;
}

function formatMessages(msgs: Msg[]): string {
  return msgs.map((m) => `### ${m.label} (${ROLE_NAMES[m.role]})\n${m.text}`).join("\n\n");
}

export function buildTurnPrompt(args: {
  participant: Participant; round: number; totalRounds: number; topic: string; newMessages: Msg[];
}): string {
  const parts = [`[라운드 ${args.round}/${args.totalRounds}]`];
  if (args.newMessages.length) parts.push(`직전 내 발언 이후 다른 참가자들의 발언:\n\n${formatMessages(args.newMessages)}`);
  else if (args.round === 1) parts.push(`주제: ${args.topic}\n네가 첫 발언자다.`);
  parts.push(`지시: ${roundInstruction(args.participant.role, args.round, args.totalRounds)}`);
  return parts.join("\n\n");
}

function formatTranscript(t: TranscriptMsg[]): string {
  return t.map((m) => `### R${m.round} · ${m.label} (${ROLE_NAMES[m.role]})\n${m.text}`).join("\n\n");
}

export function buildFallbackPrompt(args: {
  participant: Participant; round: number; totalRounds: number; topic: string; transcript: TranscriptMsg[];
}): string {
  return [
    `[라운드 ${args.round}/${args.totalRounds}] (이전 대화 세션을 이어갈 수 없어 전체 기록을 다시 전달한다)`,
    `주제: ${args.topic}`,
    `지금까지의 전체 토론:\n\n${formatTranscript(args.transcript)}`,
    `지시: ${roundInstruction(args.participant.role, args.round, args.totalRounds)}`,
  ].join("\n\n");
}

export function buildSummaryPrompt(args: { topic: string; transcript: TranscriptMsg[] }): string {
  return [
    "토론이 끝났다. 아래 전체 토론을 바탕으로 최종 결론 글을 작성해. 특정 참가자 편을 들지 말고 공정하게 정리해.",
    `주제: ${args.topic}`,
    `전체 토론:\n\n${formatTranscript(args.transcript)}`,
    `반드시 아래 네 섹션 헤더를 그대로 사용해 마크다운으로 작성해:\n${SUMMARY_SECTIONS.join("\n")}`,
  ].join("\n\n");
}
