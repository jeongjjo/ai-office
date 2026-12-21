import { createContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { EvidenceSnippet, SessionMeta } from "../../server/types.ts";
import { fetchEvidence } from "../api.ts";
import type { EvidenceRef } from "../evidenceRef.ts";

/** 근거 링크 열기 함수. null이면(참고 폴더 없는 세션·provider 밖) 인라인 코드를 링크로 만들지 않는다 */
export const EvidenceContext = createContext<((ref: EvidenceRef) => void) | null>(null);

/** 근거 링크를 켤 세션: 참고 폴더 + 시작 때 고정값(referencePin). 고정값 없는 옛 세션은 서버가 409로 거부하므로 링크도 안 만든다 */
export const evidenceEnabled = (meta: SessionMeta | undefined) => !!meta?.referenceDir && !!meta.referencePin;

export const vscodeUrl = (absPath: string, line?: number) => `vscode://file${encodeURI(absPath)}:${line ?? 1}`;

const refLabel = (path: string, start?: number, end?: number) =>
  start === undefined ? path : end !== undefined && end !== start ? `${path}:${start}-${end}` : `${path}:${start}`;

/** 파일 조각 표시. 내용은 텍스트로만 렌더링한다(마크다운·HTML 해석 금지) */
export function EvidenceView({ snippet }: { snippet: EvidenceSnippet }) {
  const { from, start, end } = snippet;
  return (
    <pre className="evidence-code">
      {snippet.lines.map((text, i) => {
        const n = from + i;
        const hl = start !== undefined && n >= start && n <= (end ?? start);
        return (
          <span key={n} className={hl ? "hl" : undefined}>
            <span className="ln">{n}</span>{text}{"\n"}
          </span>
        );
      })}
    </pre>
  );
}

type PanelState = { ref: EvidenceRef; snippet?: EvidenceSnippet; error?: string };

/** 세션 화면을 감싸 근거 링크를 켜고, 클릭하면 패널(dialog)에 조각을 띄운다. 세션이 바뀌면 key로 초기화할 것 */
export function EvidenceProvider({ sessionId, enabled, children }: { sessionId: string | null; enabled: boolean; children: ReactNode }) {
  const [panel, setPanel] = useState<PanelState | null>(null);
  const [feedback, setFeedback] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const seq = useRef(0);

  function open(ref: EvidenceRef) {
    if (!sessionId) return;
    const mine = ++seq.current;
    opener.current = document.activeElement as HTMLElement | null;
    setPanel({ ref });
    setFeedback("");
    if (!dialog.current?.open) dialog.current?.showModal();
    // 앞 요청이 늦게 끝나도 나중 클릭 결과를 덮어쓰지 않게 순번 비교
    fetchEvidence(sessionId, ref).then(
      (snippet) => { if (seq.current === mine) setPanel({ ref, snippet }); },
      (e: unknown) => { if (seq.current === mine) setPanel({ ref, error: e instanceof Error ? e.message : String(e) }); },
    );
  }

  useEffect(() => {
    if (panel?.snippet?.start !== undefined) dialog.current?.querySelector(".evidence-code .hl")?.scrollIntoView({ block: "center" });
  }, [panel?.snippet]);

  async function copyPath() {
    const s = panel?.snippet;
    if (!s) return;
    try {
      await navigator.clipboard.writeText(refLabel(s.relPath, s.start, s.end));
      setFeedback("복사 완료");
    } catch {
      setFeedback("복사 실패");
    }
  }

  const s = panel?.snippet;
  return (
    <EvidenceContext.Provider value={enabled && sessionId ? open : null}>
      {children}
      {enabled && sessionId && (
        <dialog ref={dialog} className="evidence" aria-label="근거 파일"
          onClose={() => { seq.current++; setPanel(null); opener.current?.focus({ preventScroll: true }); }}
          onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
          {panel && (
            <div className="evidence-body">
              <header>
                <h2><code>{s ? refLabel(s.relPath, s.start, s.end) : refLabel(panel.ref.path, panel.ref.start, panel.ref.end)}</code></h2>
                <button type="button" className="icon-button" onClick={() => dialog.current?.close()} aria-label="닫기">✕</button>
              </header>
              {s && (
                <div className="evidence-actions">
                  <a className="button" href={vscodeUrl(s.absPath, s.start)}>VS Code에서 열기</a>
                  <button type="button" onClick={copyPath}>경로 복사</button>
                  <span role="status">{feedback}</span>
                </div>
              )}
              <p className="evidence-note">현재 파일 기준 · 발언 이후 바뀌었을 수 있음</p>
              {panel.error ? <p className="evidence-error">{panel.error}</p> : s ? <EvidenceView snippet={s} /> : <p>불러오는 중…</p>}
            </div>
          )}
        </dialog>
      )}
    </EvidenceContext.Provider>
  );
}
