import { useRef } from "react";

export type Mode = "debate" | "execute" | "duel";
const TABS: { id: Mode; label: string; hint: string }[] = [
  { id: "debate", label: "토론", hint: "순서대로 의견을 주고받아 결론" },
  { id: "execute", label: "실행", hint: "계획 승인 후 사본에서 구현·검토" },
  { id: "duel", label: "대결", hint: "같은 과제를 각자 풀고 비교·선택" },
];

/** 새 세션 종류 탭 (ARIA 탭 패턴: 화살표 키로 이동, 선택된 탭만 Tab 포커스) */
export function ModeTabs(props: { mode: Mode; onChange: (mode: Mode) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = (i + d + TABS.length) % TABS.length;
    props.onChange(TABS[next].id);
    refs.current[next]?.focus();
  };
  return (
    <div className="mode-tabs" role="tablist" aria-label="세션 종류">
      {TABS.map((t, i) => {
        const selected = props.mode === t.id;
        return (
          <button key={t.id} ref={(el) => { refs.current[i] = el; }} type="button" role="tab"
            id={`mode-tab-${t.id}`} aria-selected={selected} aria-controls="mode-panel" tabIndex={selected ? 0 : -1}
            className={selected ? "active" : ""} onClick={() => props.onChange(t.id)} onKeyDown={(e) => onKeyDown(e, i)}>
            {t.label}
            <small>{t.hint}</small>
          </button>
        );
      })}
    </div>
  );
}
