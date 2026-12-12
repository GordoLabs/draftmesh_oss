// Epic #406 Phase 2 — ONE right-side rail.
//
// Comments and History used to be independent panels,
// each with its own header toggle, each able to arbitrate another closed when
// the doc region ran out of width (BOTH_PANELS_MIN_PX / ALL_PANELS_MIN_PX).
// A toggle per panel is a decision the reader has to make before
// they can ask one question, and the arbitration meant opening the thing you
// wanted could silently take away the thing you were looking at.
//
// So: one rail, one open/closed flag, one tab row. Nothing evicts anything —
// the prose column simply shrinks. The rail is 340px (the board's `.insp`),
// its tab row 42px (`.tabs`), and the active tab is a blue underline.

import { useCallback, useRef, type KeyboardEvent, type ReactNode } from "react";
import { HelpLink, type HelpTopicId } from "./help-link";

/** The rail's tabs, in the order the board prints them. */
export type InspectorTab = "comments" | "history";

/**
 * Narrow an untrusted tab value (a remembered tab written before a tab was
 * withdrawn, or any other stale string) to one the rail still draws. Anything
 * else is `undefined`, and the caller falls back to Comments.
 */
export function asInspectorTab(value: unknown): InspectorTab | undefined {
  return value === "comments" || value === "history" ? value : undefined;
}

export interface InspectorTabSpec {
  id: InspectorTab;
  label: string;
}

/**
 * Session memory of which tab a document was last left on.
 *
 * A plain module Map, exactly like `doc-mode-memory`: the rail's subtree is
 * unmounted by the seed guard on every path change, so per-component state
 * would mean "remember it until you look at another document". Not persisted
 * — a tab is a place you were, not a preference.
 */
const rememberedTabs = new Map<string, InspectorTab>();

// Length-prefixed rather than separator-joined: a workspace id or path may
// contain any character, and a prefix cannot collide.
function memoryKey(ws: string, path: string): string {
  return `${ws.length}|${ws}${path}`;
}

export function getRememberedInspectorTab(ws: string, path: string): InspectorTab | undefined {
  return asInspectorTab(rememberedTabs.get(memoryKey(ws, path)));
}

export function rememberInspectorTab(ws: string, path: string, tab: InspectorTab): void {
  rememberedTabs.set(memoryKey(ws, path), tab);
}

/** Test seam — the Map outlives `cleanup()`, so a file that asserts the
 *  default tab has to be able to start from a blank one. */
export function resetInspectorTabMemoryForTests(): void {
  rememberedTabs.clear();
}

/**
 * The board's `clampTab`: a remembered (or command-requested) tab that is not
 * on offer for THIS document falls back to Comments.
 *
 * A RENDER-TIME derivation — the same rule the comments filter chips follow.
 * Deriving it in an effect instead would paint one frame of a tab whose body
 * cannot render before correcting itself.
 *
 * The caller then writes the clamped value back into its own requested-tab
 * state once the rail is open (see document-view.tsx). That is not a second
 * derivation: without it the request keeps naming a tab nobody can see, and
 * the rail jumps to it the moment that tab returns.
 */
export function clampInspectorTab(
  tab: InspectorTab,
  tabs: readonly InspectorTabSpec[]
): InspectorTab {
  if (tabs.some((t) => t.id === tab)) return tab;
  // The FIRST offered tab, not a hard-coded "comments": a document with no
  // markers (a JSON dashboard) offers no Comments tab at all, and falling back
  // to a tab that is not in the row would leave the rail showing nothing with
  // nothing selected.
  return tabs[0]?.id ?? "comments";
}

/**
 * Epic #406 Phase 3 — "every panel and dialog deep-links to its Help topic".
 *
 * The rail's Help link follows the ACTIVE TAB rather than naming the rail:
 * "Inspector" is not a thing the guide has a chapter about, and a reader on
 * the History tab asking for help wants history, not a table of contents.
 */
const TAB_HELP_TOPIC: Record<InspectorTab, HelpTopicId> = {
  comments: "comments-and-review",
  history: "history-and-search",
};

export interface InspectorProps {
  tabs: readonly InspectorTabSpec[];
  activeTab: InspectorTab;
  onSelectTab: (tab: InspectorTab) => void;
  children: ReactNode;
}

/**
 * The rail. Deliberately renders ONLY the active tab's body (the caller passes
 * it as `children`): History's fetch is lazy by design, and a
 * hidden-but-mounted body would re-add the request per doc open that laziness
 * exists to avoid.
 */
export function Inspector(props: InspectorProps) {
  const { tabs, activeTab, onSelectTab, children } = props;
  const buttonRefs = useRef<Map<InspectorTab, HTMLButtonElement>>(new Map());

  /**
   * The other half of the roving tabIndex.
   *
   * `tabIndex={active ? 0 : -1}` puts exactly one tab in the Tab order, which
   * is right — and useless on its own, because it also makes the others
   * unreachable. The arrows are how a keyboard gets to them (WAI-ARIA's tabs
   * pattern), wrapping at both ends, with Home/End for the row's edges.
   *
   * AUTOMATIC activation: moving focus also selects. The alternative (Space
   * to commit) exists for tab panels whose content is expensive to swap, and
   * this rail is the opposite — it renders only the active body, so the
   * arrow IS the gesture. It also keeps the keyboard's behaviour identical to
   * the mouse's, where one click both focuses and selects.
   */
  const handleTabsKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const index = tabs.findIndex((t) => t.id === activeTab);
      if (index === -1 || tabs.length === 0) return;
      let nextIndex: number;
      switch (e.key) {
        case "ArrowRight":
          nextIndex = (index + 1) % tabs.length;
          break;
        case "ArrowLeft":
          nextIndex = (index - 1 + tabs.length) % tabs.length;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = tabs.length - 1;
          break;
        default:
          return;
      }
      const next = tabs[nextIndex];
      // `noUncheckedIndexedAccess`: every index above is already in range, so
      // this can only be undefined if `tabs` changed under us — in which case
      // doing nothing beats moving focus somewhere arbitrary.
      if (next === undefined) return;
      e.preventDefault();
      if (next.id !== activeTab) onSelectTab(next.id);
      // Focus follows the SELECTION, not the other way round: the row is
      // re-rendered with the new tabIndex either way, and a focus() on a
      // button that is about to lose `tabIndex=0` is still the button the
      // reader is standing on.
      buttonRefs.current.get(next.id)?.focus();
    },
    [tabs, activeTab, onSelectTab]
  );

  return (
    <aside
      id="inspector"
      data-dm-inspector
      className="sticky top-0 flex max-h-full w-[340px] shrink-0 flex-col self-start overflow-hidden border-l border-zinc-200 bg-white max-sm:static max-sm:max-h-none max-sm:w-full max-sm:self-stretch max-sm:rounded-lg max-sm:border"
    >
      {/* The Help link is a SIBLING of the tablist, never a child of it: a
          tablist owns only `role="tab"` children, and a button inside this one
          would also eat the arrow keys the row's handler is listening for. */}
      <div className="flex h-[42px] shrink-0 items-center justify-between border-b border-zinc-200 pr-3">
      <div
        role="tablist"
        aria-label="Inspector"
        onKeyDown={handleTabsKeyDown}
        className="flex h-[42px] min-w-0 items-center gap-4 px-4"
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`inspector-tab-${tab.id}`}
              data-dm-inspector-tab={tab.id}
              aria-selected={active}
              aria-controls="inspector-body"
              tabIndex={active ? 0 : -1}
              ref={(el) => {
                if (el === null) buttonRefs.current.delete(tab.id);
                else buttonRefs.current.set(tab.id, el);
              }}
              onClick={() => onSelectTab(tab.id)}
              className={
                "-mb-px inline-flex h-[42px] items-center border-b-2 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 " +
                (active
                  ? "border-blue-500 text-blue-800"
                  : "border-transparent text-zinc-500 hover:text-zinc-900")
              }
            >
              {tab.label}
            </button>
          );
        })}
      </div>
        <HelpLink
          topicId={TAB_HELP_TOPIC[activeTab]}
          label="?"
          className="shrink-0 px-1 text-[13px] leading-none"
        />
      </div>
      <div
        id="inspector-body"
        role="tabpanel"
        aria-labelledby={`inspector-tab-${activeTab}`}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3 pt-2.5"
      >
        {children}
      </div>
    </aside>
  );
}
