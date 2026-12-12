// The document header's "More actions" menu (epic #406, Phase 0+1).
//
// The phase's whole trade: the header row is one constant 48px line, so the
// verbs that used to draw their own button — Export, Share, Ask for sign-off,
// the agent handoff, View markdown source — land HERE, and in the command
// palette, which is what makes demoting them honest rather than hiding them.
//
// The trigger and the popover live in one component because the three things
// that make a menu usable are all relationships between them: the anchor
// (right-aligned under the button, as the boards draw it), the outside-click
// dismissal (which must not count a click on the trigger as "outside", or the
// button would close and reopen in one press), and focus return on Escape.
//
// The OPEN flag is the caller's, not ours. The header closes this menu on a
// mode change, a path change and on every modal it opens — a dismissal rule
// that lives outside the menu because the menu cannot see any of those.

import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { CheckIcon, DotsIcon } from "./doc-header-icons";

/** One selectable row. `disabled` keeps the row PRESENT with its reason on
 *  `title` — used where a verb exists but is momentarily blocked (a failed PM
 *  serialization, an export already running). A verb the viewer may never run
 *  is omitted from `items` entirely instead. */
export interface DocOverflowRow {
  kind: "row";
  id: string;
  label: string;
  /** Already formatted for the platform (`⌘⇧M` / `Ctrl+Shift+M`). */
  shortcut?: string;
  icon?: JSX.Element;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
}

export interface DocOverflowSeparator {
  kind: "separator";
  id: string;
}

/** One choice in a mutually exclusive set (#759's L4 fold: the document mode
 *  moves into this menu as radio rows). Same disabled-with-reason contract as
 *  a row. */
export interface DocOverflowRadioRow {
  kind: "radio";
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
}

/** An on/off option that qualifies a neighbouring verb (#1186 U3: "Include
 *  the sign-off record" beside the export rows). Unlike every other row,
 *  toggling it does NOT close the menu — the reader ticks it and then picks
 *  the verb it qualifies. Same disabled-with-reason contract as a row. */
export interface DocOverflowCheckboxRow {
  kind: "checkbox";
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onToggle: () => void;
}

/** A labelled set of radio rows, drawn as `role="group"`. */
export interface DocOverflowGroup {
  kind: "group";
  id: string;
  label: string;
  items: readonly DocOverflowRadioRow[];
}

export type DocOverflowItem =
  | DocOverflowRow
  | DocOverflowSeparator
  | DocOverflowGroup
  | DocOverflowCheckboxRow;

type DocOverflowFocusable = DocOverflowRow | DocOverflowRadioRow | DocOverflowCheckboxRow;

/** Every focusable entry, in document order: top-level rows plus each group's
 *  radios. The roving index counts THIS list, so arrow keys reach the radios
 *  and Home/End wrap across the group. */
function focusables(items: readonly DocOverflowItem[]): DocOverflowFocusable[] {
  const out: DocOverflowFocusable[] = [];
  for (const item of items) {
    if (item.kind === "row" || item.kind === "checkbox") out.push(item);
    else if (item.kind === "group") out.push(...item.items);
  }
  return out;
}

/**
 * The next enabled index from `from`, stepping by `step` and wrapping; -1 when
 * every row is disabled. A disabled row keeps its native `disabled` (it cannot
 * take focus), so the roving index must never land on one — otherwise focus
 * stays on the trigger and the whole menu is unreachable by keyboard.
 * `from = -1, step = 1` is the first enabled row; `from = n, step = -1` the last.
 */
export function nextEnabledIndex(disabled: readonly boolean[], from: number, step: 1 | -1): number {
  const n = disabled.length;
  for (let k = 1; k <= n; k += 1) {
    const i = (((from + step * k) % n) + n) % n;
    if (disabled[i] !== true) return i;
  }
  return -1;
}

const ROW_CLASS =
  "flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";

export function DocOverflowMenu(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly DocOverflowItem[];
}): JSX.Element {
  const { open, onOpenChange, items } = props;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [active, setActive] = useState(0);

  const rows = focusables(items);
  const disabled = rows.map((r) => r.disabled === true);
  // The roving index, resolved onto an ENABLED row (a disabled row cannot take
  // focus); -1 only when every row is disabled.
  const current =
    active >= 0 && active < rows.length && disabled[active] !== true
      ? active
      : nextEnabledIndex(disabled, -1, 1);

  // Opening always starts at the first (enabled) row: the menu is short and
  // the reader's eye is already at the top of it. Reset on CLOSE too, so the
  // next open does not restore a highlight from the previous one.
  useEffect(() => {
    if (!open) setActive(0);
  }, [open]);

  // Focus follows the active row while the menu is open — arrow keys move real
  // focus rather than a painted highlight, which is what a screen reader
  // announces and what Enter/Space already act on.
  useEffect(() => {
    if (!open || current < 0) return;
    const el = itemRefs.current[current] ?? null;
    el?.focus();
  }, [open, current]);

  // Outside click. `mousedown`, not `click`: a click that starts inside the
  // menu and ends outside it (a drag over a row) is not a dismissal, and
  // `mousedown` is also what closes the menu BEFORE another control's own
  // click handler runs. The trigger is inside `wrapRef`, so pressing it while
  // open falls through to the button's own toggle instead of closing here and
  // reopening there.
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
    if (rows.length === 0) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      onOpenChange(false);
      triggerRef.current?.focus();
      return;
    }
    const step = (to: number): void => {
      if (to >= 0) setActive(to);
    };
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, current, 1));
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, current < 0 ? rows.length : current, -1));
      return;
    }
    if (ev.key === "Home") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, -1, 1));
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      step(nextEnabledIndex(disabled, rows.length, -1));
    }
  }

  let rowIndex = -1;

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        ref={triggerRef}
        data-dm-doc-overflow
        data-dm-overflow-trigger
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="More actions"
        onClick={() => onOpenChange(!open)}
        className={
          "inline-flex h-8 w-8 items-center justify-center rounded-lg border text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 " +
          (open
            ? "border-zinc-400 bg-zinc-200 text-zinc-900"
            : "border-zinc-300 bg-white hover:bg-zinc-50")
        }
      >
        <DotsIcon className="h-4 w-4" />
      </button>
      {open ? (
        <div
          role="menu"
          aria-label="Document actions"
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 top-full z-40 mt-1 min-w-[16rem] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-lg"
        >
          {items.map((item) => {
            if (item.kind === "separator") {
              return <div key={item.id} role="separator" className="my-1.5 h-px bg-zinc-200" />;
            }
            if (item.kind === "group") {
              return (
                <div
                  key={item.id}
                  role="group"
                  aria-label={item.label}
                  data-dm-overflow-group={item.id}
                >
                  {item.items.map((radio) => {
                    rowIndex += 1;
                    const index = rowIndex;
                    return (
                      <button
                        key={radio.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={radio.checked}
                        data-dm-overflow-row={radio.id}
                        ref={(el) => {
                          itemRefs.current[index] = el;
                        }}
                        tabIndex={index === current ? 0 : -1}
                        disabled={radio.disabled === true}
                        aria-disabled={radio.disabled === true}
                        {...(radio.title !== undefined ? { title: radio.title } : {})}
                        onFocus={() => setActive(index)}
                        onClick={() => {
                          onOpenChange(false);
                          radio.onSelect();
                        }}
                        className={
                          ROW_CLASS + (radio.checked ? " font-semibold text-zinc-900" : "")
                        }
                      >
                        <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                          {radio.checked ? <CheckIcon className="h-4 w-4" /> : null}
                        </span>
                        <span className="truncate">{radio.label}</span>
                      </button>
                    );
                  })}
                </div>
              );
            }
            if (item.kind === "checkbox") {
              rowIndex += 1;
              const index = rowIndex;
              const box = item;
              return (
                <button
                  key={box.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={box.checked}
                  data-dm-overflow-row={box.id}
                  ref={(el) => {
                    itemRefs.current[index] = el;
                  }}
                  tabIndex={index === current ? 0 : -1}
                  disabled={box.disabled === true}
                  aria-disabled={box.disabled === true}
                  {...(box.title !== undefined ? { title: box.title } : {})}
                  onFocus={() => setActive(index)}
                  // Toggling keeps the menu open. Enter/Space are handled on
                  // keydown (and the native Space-keyup activation suppressed)
                  // so one press is exactly one toggle on every engine.
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      if (box.disabled !== true) box.onToggle();
                    }
                  }}
                  onKeyUp={(ev) => {
                    if (ev.key === " ") ev.preventDefault();
                  }}
                  onClick={() => box.onToggle()}
                  className={ROW_CLASS}
                >
                  <span aria-hidden="true" className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
                    {box.checked ? <CheckIcon className="h-4 w-4" /> : null}
                  </span>
                  <span className="truncate">{box.label}</span>
                </button>
              );
            }
            rowIndex += 1;
            const index = rowIndex;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-dm-overflow-row={item.id}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                tabIndex={index === current ? 0 : -1}
                disabled={item.disabled === true}
                aria-disabled={item.disabled === true}
                {...(item.title !== undefined ? { title: item.title } : {})}
                onFocus={() => setActive(index)}
                onClick={() => {
                  onOpenChange(false);
                  item.onSelect();
                }}
                className={ROW_CLASS}
              >
                {item.icon ?? null}
                <span className="truncate">{item.label}</span>
                {item.shortcut !== undefined ? (
                  <span aria-hidden="true" className="ml-auto font-mono text-[11px] text-zinc-400">
                    {item.shortcut}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
