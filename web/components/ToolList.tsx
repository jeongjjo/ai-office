import type { ViewTool } from "../sessionView.ts";

const ICONS: Record<ViewTool["kind"], string> = { read: "📄", search: "🔍", command: "⌘", web: "🌐", other: "•" };

/** "도구 N건 · 파일 a · 명령 b · 웹 c" (0인 종류 생략, 파일 = 읽기 + 검색) */
export function toolSummary(tools: ViewTool[]): string {
  const n = (...kinds: ViewTool["kind"][]) => tools.filter((t) => kinds.includes(t.kind)).length;
  const parts = [["파일", n("read", "search")], ["명령", n("command")], ["웹", n("web")]] as const;
  return [`도구 ${tools.length}건`, ...parts.filter(([, c]) => c > 0).map(([l, c]) => `${l} ${c}`)].join(" · ");
}

/** 참고 폴더 안 절대경로를 상대경로로 줄인다. 경로 구분자 단위로만 판정한다 (/ref 와 /ref2 구분) */
export function displayTarget(target: string, referenceDir?: string): string {
  if (!referenceDir) return target;
  const ref = referenceDir.replace(/\/+$/, "");
  if (target === ref) return ".";
  return target.startsWith(`${ref}/`) ? target.slice(ref.length + 1) : target;
}

function shown(t: ViewTool, referenceDir?: string): string {
  if (t.kind === "read") return displayTarget(t.target, referenceDir);
  // Grep·Glob: "패턴 in /경로" 의 경로만 줄인다
  if (t.kind === "search") {
    const i = t.target.lastIndexOf(" in /");
    if (i >= 0) return `${t.target.slice(0, i)} in ${displayTarget(t.target.slice(i + 4), referenceDir)}`;
  }
  return t.target;
}

const stateText = (t: ViewTool) =>
  t.state === "running" ? "⏳" : t.state === "ok" ? "✓" : t.state === "unknown" ? "결과 미확인" : `✗${t.exitCode !== undefined ? ` ${t.exitCode}` : ""}`;

/** 발언 중 AI가 읽은 파일·실행한 명령·웹 검색 (기본 접힘). 대상은 텍스트로만 렌더링한다 */
export function ToolList({ tools = [], notice, referenceDir }: { tools?: ViewTool[]; notice?: string; referenceDir?: string }) {
  if (!tools.length && !notice) return null;
  return (
    <details className="tools">
      <summary>{tools.length ? toolSummary(tools) : "도구 기록"}</summary>
      {tools.length > 0 && (
        <ul>
          {tools.map((t) => (
            <li key={t.callId} className={`tool tool-${t.state}`}>
              <span className="tool-icon" aria-hidden="true">{ICONS[t.kind]}</span>
              <code className="tool-target">{shown(t, referenceDir)}</code>
              <span className="tool-state">{stateText(t)}</span>
            </li>
          ))}
        </ul>
      )}
      {notice && <p className="tool-notice">⚠ {notice}</p>}
    </details>
  );
}
