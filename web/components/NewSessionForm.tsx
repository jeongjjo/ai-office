import { useEffect, useState } from "react";
import type { Role } from "../../server/types.ts";
import type { AgentInfo } from "../api.ts";
import { reconcileSelection, unavailableReason } from "../agentStatus.ts";
import { ROLE_LABELS } from "../labels.ts";
import { parseRoundsChoice, RoundsSelect, type RoundsChoice } from "./RoundsSelect.tsx";

type Slot = { agentId: string; role: Role };
const MIN = 2;
const MAX = 4;

export function NewSessionForm(props: {
  agents: AgentInfo[];
  disabled: boolean;
  onSubmit: (input: { topic: string; participants: Slot[]; referenceDir?: string; independentFirst?: boolean } & RoundsChoice) => Promise<void>;
}) {
  const { agents } = props;
  // 첫 기본 선택은 참고 폴더 없이 고를 수 있는 것 중에서
  const selectable = agents.filter((a) => !unavailableReason(a, { referenceDir: false }));
  const first = selectable[0]?.id ?? agents[0]?.id ?? "";
  const second = selectable[1]?.id ?? first;
  const [topic, setTopic] = useState("");
  const [rounds, setRounds] = useState("3");
  const [referenceDir, setReferenceDir] = useState("");
  const [independentFirst, setIndependentFirst] = useState(true);
  const [slots, setSlots] = useState<Slot[]>([
    { agentId: first, role: "proposer" },
    { agentId: second, role: "critic" },
  ]);
  // 관리 창에서 숨긴 에이전트가 선택돼 있으면 화면엔 다른 이름이 보이는데 숨긴 id로 제출된다 → 목록이 바뀌면 정리
  useEffect(() => {
    setSlots((s) => {
      const ids = s.map((x) => x.agentId);
      const next = reconcileSelection(ids, agents);
      return next === ids ? s : s.map((x, i) => ({ ...x, agentId: next[i] }));
    });
  }, [agents]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reasonOf = (a: AgentInfo) => unavailableReason(a, { referenceDir: !!referenceDir.trim() });
  const update = (i: number, patch: Partial<Slot>) => setSlots((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const move = (i: number, d: -1 | 1) =>
    setSlots((s) => {
      const n = s.slice();
      [n[i], n[i + d]] = [n[i + d], n[i]];
      return n;
    });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await props.onSubmit({ topic, participants: slots, ...parseRoundsChoice(rounds), ...(independentFirst ? { independentFirst: true } : {}), ...(referenceDir.trim() ? { referenceDir: referenceDir.trim() } : {}) });
      setTopic("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="new-session" onSubmit={submit}>
      <label className="field">
        <span>주제</span>
        <textarea value={topic} onChange={(e) => setTopic(e.target.value)} rows={3} maxLength={4000} placeholder="예: 사내 위키 검색을 어떻게 개선할까?" />
      </label>
      <div className="field">
        <span>참가자 (발언 순서)</span>
        {slots.map((s, i) => (
          <div className="slot-row" key={i}>
            <select value={s.agentId} onChange={(e) => update(i, { agentId: e.target.value })}>
              {agents.map((a) => (
                <option key={a.id} value={a.id} disabled={!!reasonOf(a)}>
                  {a.avatar} {a.displayName}
                  {reasonOf(a) ? ` (${reasonOf(a)})` : ""}
                </option>
              ))}
            </select>
            <select value={s.role} onChange={(e) => update(i, { role: e.target.value as Role })}>
              {(Object.keys(ROLE_LABELS) as Role[]).map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
              <option disabled>구현자 (준비 중)</option>
              <option disabled>리뷰어 (준비 중)</option>
            </select>
            <button type="button" onClick={() => move(i, -1)} disabled={i === 0} title="위로">↑</button>
            <button type="button" onClick={() => move(i, 1)} disabled={i === slots.length - 1} title="아래로">↓</button>
            <button type="button" onClick={() => setSlots((x) => x.filter((_, j) => j !== i))} disabled={slots.length <= MIN} title="삭제">✕</button>
          </div>
        ))}
        <button type="button" className="add" onClick={() => setSlots((x) => [...x, { agentId: first, role: "free" }])} disabled={slots.length >= MAX}>
          + 참가자 추가
        </button>
      </div>
      <label className="field">
        <span>참고 폴더 (선택)</span>
        <input
          value={referenceDir}
          onChange={(e) => setReferenceDir(e.target.value)}
          placeholder="예: /Users/me/projects/my-repo — AI들이 이 폴더의 파일을 읽기 전용으로 참고"
        />
      </label>
      <label className="field inline">
        <span>라운드</span>
        <RoundsSelect value={rounds} onChange={setRounds} />
      </label>
      <label className="field inline check">
        <input type="checkbox" checked={independentFirst} onChange={(e) => setIndependentFirst(e.target.checked)} />
        <span title="1라운드는 서로의 답을 보지 않고 동시에 답한다. 2라운드부터 서로의 답을 보고 순서대로 토론한다">1라운드는 서로 안 보고 답하기</span>
      </label>
      <button type="submit" className="primary" disabled={props.disabled || busy || !topic.trim()}>
        {props.disabled ? "다른 세션 진행 중" : "토론 시작"}
      </button>
      {error && <p className="form-error">{error}</p>}
    </form>
  );
}
