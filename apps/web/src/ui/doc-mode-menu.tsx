// The document header's compact mode selector (#759, fold level L2).
//
// When the header cannot fit the four-segment mode control, it folds to this
// one button: the current mode's word plus a chevron, opening a menu of
// `menuitemradio` rows. The keyboard contract is DocOverflowMenu's
// (doc-overflow-menu.tsx) — real focus roves the rows, Arrow/Home/End move
// it, Enter/Space activate (native button), Escape closes and returns focus to
// the trigger — plus Tab, which closes, since a menu is not a tab stop. No new
// menu library.
//
// The OPEN flag is the caller's, as with the overflow menu: the header closes
// this menu when it folds further (L2→L4) and moves focus to `⋯` itself.
//
// `data-dm-mode-indicator` is NOT carried here: the header's container keeps
// it at every fold level, so selector-based waits never depend on which form
// of the selector is drawn.

import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
} from "react";
import type { DocMode } from "./doc-mode-memory";
import { CheckIcon } from "./doc-header-icons";
import { nextEnabledIndex } from "./doc-overflow-menu";

export interface DocModeOption {
  mode: DocMode;
  label: string;
  /** Present-but-blocked: the row stays, with its reason on `title`. */
  disabled?: boolean;
  title?: string;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (ref === undefined || ref === null) return;
  if (typeof ref === "function") ref(value);
  else (ref as { current: T | null }).current = value;
}

export function DocModeMenu(props: {
  mode: DocMode;
  options: readonly DocModeOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (mode: DocMode) => void;
  triggerRef?: Ref<HTMLButtonElement>;
}): JSX.Element {
  const { mode, options, open, onOpenChange, onSelect, triggerRef: externalTriggerRef } = props;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const disabled = options.map((o) => o.disabled === true);
  // Opening lands on the checked row when it is enabled, else the first
  // enabled row: a disabled row cannot take focus, and focus left on the
  // trigger would make the menu unreachable by keyboard.
  const checkedRaw = options.findIndex((o) => o.mode === mode);
  const checkedIndex =
    checkedRaw >= 0 && disabled[checkedRaw] !== true
      ? checkedRaw
      : Math.max(0, nextEnabledIndex(disabled, -1, 1));
  const [active, setActive] = useState(checkedIndex);

  const currentLabel = options.find((o) => o.mode === mode)?.label ?? mode;

  // Opening starts on the checked row (the reader's current place). Focus is
  // placed from `checkedIndex` directly, not from `active`, which may still
  // hold the previous open's row in this commit.
  useEffect(() => {
    if (!open) return;
    setActive(checkedIndex);
    itemRefs.current[checkedIndex]?.focus();
    // Only on the open transition; a mode change while open is the close path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Focus follows the active row while open — arrow keys move real focus.
  useEffect(() => {
    if (!open) return;
    itemRefs.current[active]?.focus();
    // `open` is handled above; re-running here on open would focus a stale row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Outside pointer-down closes; the trigger is inside wrapRef, so pressing it
  // while open falls through to its own toggle.
  useEffect(() => {
    if (!open) return;
    function onDown(ev: MouseEvent): void {
      const target = ev.target;
      if (target instanceof Node && wrapRef.current?.contains(target) === true) return;
      onOpenChange(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, onOpenChange]);

  function onMenuKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>): void {
    const n = options.length;
    if (ev.key === "Escape") {
      ev.preventDefault();
      onOpenChange(false);
      triggerRef.current?.focus();
      return;
    }
    if (ev.key === "Tab") {
      // Let focus move on naturally; the menu just stops being open.
      onOpenChange(false);
      return;
    }
    if (n === 0) return;
    // Arrow/Home/End skip disabled rows (they cannot take focus).
    const step = (to: number): void => {
      if (to >= 0) setActive(to);
    };
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, active, 1));
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, active, -1));
      return;
    }
    if (ev.key === "Home") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, -1, 1));
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, n, -1));
    }
  }

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        ref={(el) => {
          triggerRef.current = el;
          assignRef(externalTriggerRef, el);
        }}
        data-dm-mode-menu-trigger
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Document mode: ${currentLabel}`}
        onClick={() => onOpenChange(!open)}
        className={
          "inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 text-[13px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 " +
          (open
            ? "border-zinc-400 bg-zinc-200 text-zinc-900"
            : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50")
        }
      >
        <span>{currentLabel}</span>
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          className="h-3.5 w-3.5 text-zinc-500"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="m6.5 9.5 5.5 5.5 5.5-5.5" />
        </svg>
      </button>
      {open ? (
        <div
          role="menu"
          aria-label="Document mode"
          onKeyDown={onMenuKeyDown}
          className="absolute left-0 top-full z-40 mt-1 min-w-[10rem] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-lg"
        >
          {options.map((o, index) => {
            const checked = o.mode === mode;
            return (
              <button
                key={o.mode}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-dm-mode-menu-row={o.mode}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                tabIndex={index === active ? 0 : -1}
                disabled={o.disabled === true}
                aria-disabled={o.disabled === true}
                {...(o.title !== undefined ? { title: o.title } : {})}
                onFocus={() => setActive(index)}
                onClick={() => {
                  onOpenChange(false);
                  onSelect(o.mode);
                }}
                className={
                  "flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent" +
                  (checked ? " font-semibold text-zinc-900" : "")
                }
              >
                <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                  {checked ? <CheckIcon className="h-4 w-4" /> : null}
                </span>
                <span className="truncate">{o.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
