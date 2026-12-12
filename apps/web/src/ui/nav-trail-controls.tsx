// Issue #883 Part B (spec `specs/autodetect-links-design.md`, D6/D7, AC 10/12):
// the document header's navigation cluster — "← Back", its trail caret "▾"
// and, after a Back, "→" Forward.
//
// The whole cluster sits in ONE span that carries the header fit's `backRef`,
// so the fold ladder measures Back, the caret and Forward together (it used to
// measure the lone Back button). The caret carries `aria-expanded`, which
// `OPEN_HEADER_POPOVER_SELECTOR` already treats as an open popover: the fit
// holds its level while the trail menu is up.

import { useEffect, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { NavTrailItem } from "./nav-stack";

export interface NavTrailControlsProps {
  backRef: { current: HTMLElement | null };
  canGoBack: boolean;
  onBack?: () => void;
  canGoForward: boolean;
  onForward?: () => void;
  /** Earlier entries, newest first, each with its index in the stack. */
  trail: NavTrailItem[];
  onJumpTo?: (index: number) => void;
}

/** The trail row's title: the last path segment without its extension. */
export function trailTitle(path: string): string {
  const leaf = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const dot = leaf.lastIndexOf(".");
  return dot > 0 ? leaf.slice(0, dot) : leaf;
}

/** The trail row's secondary line: the folder, or "" at the root. */
export function trailFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
}

const CHROME =
  "inline-flex h-8 flex-none items-center border border-zinc-300 bg-white text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500";

export function NavTrailControls(props: NavTrailControlsProps): JSX.Element | null {
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const caretRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const hasTrail = props.trail.length > 0 && props.onJumpTo !== undefined;

  // The trail can empty under an open menu (a jump to the root, say).
  useEffect(() => {
    if (!hasTrail && menuOpen) setMenuOpen(false);
  }, [hasTrail, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    function onPointerDown(e: MouseEvent): void {
      if (rootRef.current !== null && e.target instanceof Node && rootRef.current.contains(e.target)) {
        return;
      }
      setMenuOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen]);

  if (!props.canGoBack && !props.canGoForward) return null;

  function closeMenu(refocus: boolean): void {
    setMenuOpen(false);
    if (refocus) caretRef.current?.focus();
  }

  function onMenuKeyDown(e: ReactKeyboardEvent<HTMLDivElement>): void {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
    );
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(at + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  }

  return (
    <span
      ref={(el) => {
        rootRef.current = el;
        props.backRef.current = el;
      }}
      data-dm-nav-trail
      className="relative inline-flex flex-none items-center gap-1"
    >
      {props.canGoBack ? (
        <span className="inline-flex flex-none items-center">
          <button
            type="button"
            aria-label="Back to previous document"
            onClick={props.onBack}
            onContextMenu={(e) => {
              if (!hasTrail) return;
              e.preventDefault();
              setMenuOpen(true);
            }}
            className={`${CHROME} px-2 ${hasTrail ? "rounded-l-lg" : "rounded-lg"}`}
          >
            ← Back
          </button>
          {hasTrail ? (
            <button
              ref={caretRef}
              type="button"
              aria-label="Recent documents trail"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
              className={`${CHROME} -ml-px rounded-r-lg px-1.5`}
            >
              <span aria-hidden="true">▾</span>
            </button>
          ) : null}
        </span>
      ) : null}
      {props.canGoForward ? (
        <button
          type="button"
          aria-label="Forward to next document"
          onClick={props.onForward}
          className={`${CHROME} rounded-lg px-2`}
        >
          →
        </button>
      ) : null}
      {menuOpen && hasTrail ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Recent documents trail"
          onKeyDown={onMenuKeyDown}
          className="absolute left-0 top-full z-40 mt-1 max-h-80 w-72 overflow-y-auto rounded-lg border border-zinc-200 bg-white py-1 shadow-lg"
        >
          {props.trail.map((item) => {
            const folder = trailFolder(item.entry.path);
            return (
              <button
                key={`${item.index}:${item.entry.ws}:${item.entry.path}`}
                type="button"
                role="menuitem"
                tabIndex={-1}
                title={item.entry.path}
                onClick={() => {
                  setMenuOpen(false);
                  props.onJumpTo?.(item.index);
                }}
                className="flex w-full flex-col items-start px-3 py-1.5 text-left hover:bg-zinc-50 focus:bg-zinc-100 focus:outline-none"
              >
                <span className="w-full truncate text-sm text-zinc-900">{trailTitle(item.entry.path)}</span>
                {folder !== "" ? (
                  <span className="w-full truncate text-xs text-zinc-500">{folder}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </span>
  );
}
