import { useEffect, useRef, type JSX, type ReactNode } from "react";
import type { SettingsSectionId } from "./settings-route";

/**
 * The Settings destination's chrome: a section nav, the active section's pane
 * and "← Back to documents". It renders full-body in place of the landing or
 * document (the mount owns that) and owns no section logic: each section
 * gates its own owner-only controls.
 *
 * At ≥ 768 px the nav is a left column; below that it is a horizontal,
 * scrollable tab row above the pane.
 */
export interface SettingsSectionDef {
  id: SettingsSectionId;
  label: string;
  render: () => ReactNode;
}

export interface SettingsPanelProps {
  /** Already filtered by the mount. */
  sections: readonly SettingsSectionDef[];
  /** When not in `sections`, the panel shows the first section. */
  active: SettingsSectionId;
  onSelect: (id: SettingsSectionId) => void;
  onClose: () => void;
}

const TITLE_ID = "dm-settings-title";

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || target.isContentEditable;
}

export function SettingsPanel(props: SettingsPanelProps): JSX.Element {
  const { sections, active, onSelect, onClose } = props;
  const section = sections.find((s) => s.id === active) ?? sections[0];
  const contentRef = useRef<HTMLDivElement>(null);

  // Escape leaves Settings, unless the person is typing in a field (Escape
  // there belongs to the field) or something inside already handled it.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (isTypingTarget(e.target)) return;
      onCloseRef.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Scroll position belongs to the section, not the panel.
  const sectionId = section?.id;
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [sectionId]);

  return (
    <section
      aria-labelledby={TITLE_ID}
      data-dm-settings-panel="true"
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-[#f5f3ed] text-[#172632] md:flex-row"
    >
      <nav
        aria-label="Settings sections"
        className="flex shrink-0 flex-col border-b border-[#d9dcd9] bg-white px-3 py-3 md:w-[257px] md:overflow-y-auto md:border-b-0 md:border-r md:py-[18px]"
      >
        <div className="flex items-center gap-2 px-3 pb-2 md:pb-3">
          <h2 id={TITLE_ID} className="text-[15px] font-bold text-[#172632]">
            Settings
          </h2>
        </div>
        <ul className="flex flex-row gap-0.5 overflow-x-auto md:flex-col md:overflow-x-visible">
          {sections.map((s) => (
            <li key={s.id} className="shrink-0">
              <button
                type="button"
                aria-current={section !== undefined && s.id === section.id ? "page" : undefined}
                onClick={() => onSelect(s.id)}
                className={`w-full whitespace-nowrap rounded-md px-3 py-2 text-left text-[13px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                  section !== undefined && s.id === section.id
                    ? "bg-[#e8edff] font-semibold text-[#2445af]"
                    : "text-[#40505d] hover:bg-[#f5f6f8] hover:text-[#172632]"
                }`}
              >
                {s.label}
              </button>
            </li>
          ))}
        </ul>
        <div className="px-1 pt-2 md:mt-auto md:pt-6">
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded px-2 py-1.5 text-left text-[12px] text-[#40505d] hover:bg-[#f5f6f8] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            ← Back to documents
          </button>
        </div>
      </nav>

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Each section carries its own heading. */}
        <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto px-4 pb-7 pt-[18px] md:px-7">
          {section !== undefined ? section.render() : null}
        </div>
      </main>
    </section>
  );
}
