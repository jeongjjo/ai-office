import { useEffect, useState } from "react";
import type { AgentInfo } from "../api.ts";
import { reconcileSelection, unavailableReason } from "../agentStatus.ts";

type Output = "analysis" | "code";

/**
 * 대결 모드 시작 폼 (UI만 — 실행은 아직 없다).
 * 같은 과제를 두 에이전트가 서로 안 보고 각자 풀고(1안·2안) → 교차 검토 → 사용자가 선택 → 반영.
 * 코드 변경까지는 실행 모드(작업 사본·diff·Codex MCP 격리)가 생긴 뒤에 켠다.
 */
export function DuelForm(props: { agents: AgentInfo[] }) {
  const { agents } = props;
  const avail = agents.filter((a) => !unavailableReason(a, { referenceDir: false }));
  const [task, setTask] = useState("");
  const [projectDir, setProjectDir] = useState("");
  const [a, setA] = useState(avail[0]?.id ?? agents[0]?.id ?? "");
  const [b, setB] = useState(avail[1]?.id ?? avail[0]?.id ?? "");
  const [output, setOutput] = useState<Output>("analysis");
  useEffect(() => {
    const [na, nb] = reconcileSelection([a, b], agents);
    if (na !== a) setA(na);
    if (nb !== b) setB(nb);
  }, [agents, a, b]);

  const agentSelect = (value: string, onChange: (v: string) => void) => (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {agents.map((x) => (
        <option key={x.id} value={x.id} disabled={!!unavailableReason(x, { referenceDir: false })}>
          {x.avatar} {x.displayName}{unavailableReason(x, { referenceDir: false }) ? ` (${unavailableReason(x, { referenceDir: false })})` : ""}
        </option>
      ))}
    </select>
  );

  return (
    <form className="new-session duel-form" onSubmit={(e) => e.preventDefault()}>
      <ol className="duel-steps">
        <li><b>각자 작성</b> 서로의 답을 보지 않고 1안·2안을 만든다</li>
        <li><b>교차 검토</b> 상대 안의 문제와 더 나은 점을 짚는다</li>
        <li><b>선택</b> 1안·2안 중 고르거나 보완을 요청한다</li>
        <li><b>반영</b> 고른 안을 브랜치/패치로 적용하고 상대가 최종 검토</li>
      </ol>
      <label className="field">
        <span>과제</span>
        <textarea value={task} onChange={(e) => setTask(e.target.value)} rows={3} maxLength={4000}
          placeholder="예: 검색 API 응답이 느린 원인을 분석하고 개선안을 내줘" />
      </label>
      <label className="field">
        <span>프로젝트 폴더</span>
        <input value={projectDir} onChange={(e) => setProjectDir(e.target.value)}
          placeholder="예: /Users/me/projects/my-repo — 두 에이전트가 같은 폴더를 각자 분석" />
      </label>
      <div className="field">
        <span>참가자</span>
        <div className="duel-agents">
          <label><b>1안</b>{agentSelect(a, setA)}</label>
          <span className="vs">VS</span>
          <label><b>2안</b>{agentSelect(b, setB)}</label>
        </div>
      </div>
      <fieldset className="field duel-output">
        <legend>결과물</legend>
        <label>
          <input type="radio" name="duel-output" value="analysis" checked={output === "analysis"} onChange={() => setOutput("analysis")} />
          분석·제안만 <small>코드는 읽기만 하고 변경안을 글로 제시</small>
        </label>
        <label className="disabled">
          <input type="radio" name="duel-output" value="code" checked={output === "code"} disabled onChange={() => setOutput("code")} />
          코드 변경까지 <small>준비 중 · 실행 모드가 필요해요</small>
        </label>
      </fieldset>
      <button type="submit" className="primary" disabled title="대결 실행은 아직 준비 중입니다">
        대결 시작 (준비 중)
      </button>
    </form>
  );
}
