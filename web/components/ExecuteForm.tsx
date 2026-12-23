import { useId, useState } from "react";
import type { SessionMeta } from "../../server/types.ts";
import type { AgentInfo, ExecutionRequest } from "../api.ts";

/** 실행 모드 시작 폼: 요구사항 또는 토론 결론, 프로젝트 폴더, 구현자(Claude만)·검토자 */
export function ExecuteForm(props: {
  agents: AgentInfo[];
  sessions: SessionMeta[];
  disabled: boolean;
  onSubmit: (input: ExecutionRequest) => Promise<void>;
}) {
  const ids = useId();
  const implementers = props.agents.filter((a) => a.adapter === "claude-cli");
  const reviewers = props.agents.filter((a) => a.adapter === "claude-cli" || a.adapter === "codex-cli");
  // 결론이 있는 토론 세션만 (끝난 세션의 결론을 입력으로)
  const concluded = props.sessions.filter((s) => s.mode !== "execute" && s.status === "done");
  const [source, setSource] = useState<"text" | "session">("text");
  const [requirement, setRequirement] = useState("");
  const [fromSessionId, setFromSessionId] = useState(concluded[0]?.id ?? "");
  const [projectDir, setProjectDir] = useState("");
  const [implementer, setImplementer] = useState(implementers.find((a) => a.available)?.id ?? implementers[0]?.id ?? "");
  const [reviewer, setReviewer] = useState(reviewers.find((a) => a.available && a.adapter === "codex-cli")?.id ?? reviewers[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = projectDir.trim() && implementer && reviewer && (source === "text" ? requirement.trim() : fromSessionId);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await props.onSubmit({
        requirement: requirement.trim(), projectDir: projectDir.trim(), implementer, reviewer,
        ...(source === "session" ? { fromSessionId } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const option = (a: AgentInfo) => (
    <option key={a.id} value={a.id} disabled={!a.available}>
      {a.avatar} {a.displayName}{a.available ? "" : " (사용 불가)"}
    </option>
  );
  return (
    <form className="new-session" onSubmit={submit}>
      <fieldset className="field">
        <legend>무엇을 구현할까</legend>
        <label className="inline check"><input type="radio" name="source" checked={source === "text"} onChange={() => setSource("text")} /> 요구사항 직접 쓰기</label>
        <label className="inline check">
          <input type="radio" name="source" checked={source === "session"} onChange={() => setSource("session")} disabled={!concluded.length} /> 토론 결론에서{concluded.length ? "" : " (결론 난 토론 없음)"}
        </label>
      </fieldset>
      {source === "session" ? (
        <div className="field">
          <label htmlFor={`${ids}-from`}>토론 세션</label>
          <select id={`${ids}-from`} value={fromSessionId} onChange={(e) => setFromSessionId(e.target.value)}>
            {concluded.map((s) => <option key={s.id} value={s.id}>{s.topic}</option>)}
          </select>
          <label htmlFor={`${ids}-req`}>추가 요구사항 (선택)</label>
          <textarea id={`${ids}-req`} value={requirement} onChange={(e) => setRequirement(e.target.value)} rows={2} maxLength={4000} />
        </div>
      ) : (
        <div className="field">
          <label htmlFor={`${ids}-req`}>요구사항</label>
          <textarea id={`${ids}-req`} value={requirement} onChange={(e) => setRequirement(e.target.value)} rows={3} maxLength={4000} required
            placeholder="예: 로그인 실패 시 남은 시도 횟수를 보여 줘" />
        </div>
      )}
      <div className="field">
        <label htmlFor={`${ids}-dir`}>프로젝트 폴더 (절대경로)</label>
        <input id={`${ids}-dir`} value={projectDir} onChange={(e) => setProjectDir(e.target.value)} required spellCheck={false} autoCapitalize="none" autoCorrect="off"
          aria-describedby={`${ids}-dir-help`} placeholder="/Users/me/projects/my-repo" />
        <small id={`${ids}-dir-help`} className="hint">
          원본은 바꾸지 않는다. 승인하면 외부 사본(~/Library/Application Support/comm)에서 구현한다. comm 저장소 자신(세션 기록 폴더가 든 폴더)은 원본으로 쓸 수 없다.
        </small>
      </div>
      <div className="field slot-row">
        <label htmlFor={`${ids}-impl`}>구현자</label>
        <select id={`${ids}-impl`} value={implementer} onChange={(e) => setImplementer(e.target.value)}>{implementers.map(option)}</select>
        <label htmlFor={`${ids}-rev`}>검토자</label>
        <select id={`${ids}-rev`} value={reviewer} onChange={(e) => setReviewer(e.target.value)}>{reviewers.map(option)}</select>
      </div>
      <p className="exec-notice">
        ⚠️ 프로젝트 소스코드가 각 CLI를 통해 Anthropic·OpenAI로 전송된다. 구현자는 Claude만 쓸 수 있고 셸(Bash) 없이 파일만 고친다. 테스트 실행·원본 적용은 하지 않는다.
      </p>
      <button type="submit" className="primary" disabled={props.disabled || busy || !ready}>
        {props.disabled ? "다른 세션 진행 중" : "계획 세우기"}
      </button>
      <p className="form-error" aria-live="polite">{error}</p>
    </form>
  );
}
