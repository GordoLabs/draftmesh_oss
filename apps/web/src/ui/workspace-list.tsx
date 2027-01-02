// WorkspaceList — the rows inside the workspace SWITCHER (epic #406, Phase 2).
//
// Phase 2 splits the old picker in two. This list is the switching half, and
// it now carries exactly what switching needs: the workspace's name, when you
// were last in it, and a mark on the one you are in. Everything that was
// administration of the list — the kind word and its filter chips, the per-row
// sync toggle, the per-row unregister control, the adoption hint, the
// duplicate-folder pill — is gone from the switcher. A workspace's kind and its
// adoption hint now show only in its landing page header
// (`workspace-landing-header.tsx`); the rest left with the local app (ADR-040).
// The switcher only switches.
//
// What deliberately STAYED, because each is a fact about a row you are about
// to open rather than a control that administers it:
// - the capability label ("Can comment", "Can suggest", "View only") and its
//   own quiet group heading: on this server `access: "shared"` means the
//   caller's role here is below edit, never that someone shared it, so the
//   row says what the caller can do once it is open;
// - the availability pill: an unavailable row cannot be opened at all, and a
//   row that silently refuses a click is worse than one that says why.
//
// Structure is three groups in ONE listbox, in this order:
//   Recent (≤4, newest first) · All workspaces · N · Limited access
// A workspace in Recent is NOT repeated under "All" — a duplicate row in a
// list you navigate with arrow keys is a trap — but the "All workspaces · N"
// count names the whole registry, exactly as the prototype board does.
//
// ONE `<ul role="listbox" aria-label="Workspaces">` with `role="option"` rows
// is a hard contract, not an implementation detail: `shell-test-utils.ts`'s
// `openWorkspacePicker()` resolves the listbox by that name and 61 test files
// go through it. Group headings are `role="presentation"` so they never join
// the option set.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from "react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { workspaceDisplayName } from "../workspaces/workspace-label";
import { formatRelativeTime } from "./relative-time";
import { WorkspaceTile } from "./workspace-tile";

/** One row as rendered: which group it sits in, and under which key. */
interface SwitcherRow {
  summary: WorkspaceSummary;
  key: string;
}

export interface WorkspaceListProps {
  workspaces: WorkspaceSummary[];
  selectedWs: string | null;
  onSelectWs: (ws: string) => void;
  /**
   * The browser's recently-opened records (`recent-workspaces.ts`), newest
   * first. Rows naming a workspace that is not in `workspaces` are ignored —
   * unregistering is self-healing that way, with no second write — and the
   * first `RECENT_ROWS` survivors become the "Recent" group. Omit (or pass an
   * empty list) and the group is absent, not empty.
   */
  recent?: readonly { ws: string; at: number }[];
  /**
   * The clock the "opened …" column renders from. A required-ish parameter in
   * spirit (see relative-time.ts): passed explicitly by the picker so the
   * string and the order it sits in cannot disagree. Defaults to `Date.now()`
   * for the handful of callers that render one static frame.
   */
  now?: number;
  /**
   * How many things in the CURRENT workspace are waiting on this viewer. The
   * chip rides the current row only — a count for a workspace you are not in
   * would need a sweep per workspace, which the inbox door does not offer.
   * Omitted or 0 renders no chip.
   */
  waitingCount?: number;
  /**
   * How many workspaces are REGISTERED, for the "All workspaces · N" heading.
   *
   * Separate from `workspaces` on purpose. The switcher's search field filters
   * the rows it passes down, and a heading that counted those said "All
   * workspaces · 1" while one match was showing — which is the one thing that
   * heading must never say, because N is how a person knows whether the search
   * is hiding anything. The prototype board prints the whole registry there,
   * and so does this. Omitted, it falls back to the rows in hand (the callers
   * that render an unfiltered list).
   */
  totalCount?: number;
  /** Mark the row Enter opens from the search field: the first that can open. */
  markFirst?: boolean;
  /** ArrowUp on the first row: back to the search field. */
  onLeaveTop?: () => void;
}

/**
 * The row's capability label. On this server `access: "shared"` means the
 * caller's role here is comment-only or below — so the label names what the
 * caller can do, and says nothing about anyone sharing anything. Nothing for
 * an edit-level row or a capability the host did not send.
 */
export function capabilityLabel(summary: Pick<WorkspaceSummary, "workspaceCapability">): string | null {
  switch (summary.workspaceCapability) {
    case "comment":
      return "Can comment";
    case "suggest":
      return "Can suggest";
    case "view":
      return "View only";
    default:
      return null;
  }
}

/** Whether a row opens on click/Enter. */
function isOpenable(summary: WorkspaceSummary): boolean {
  return summary.availability === "available";
}

/** At most this many rows in the "Recent" group. */
const RECENT_ROWS = 4;

/**
 * "opened 3d ago" from a recency record.
 *
 * `formatRelativeTime` is the one clock vocabulary in the app, but its short
 * buckets ("3d", "2h") are chip-sized: read as a sentence fragment after
 * "opened" they need the "ago" the chips get from their context. The word
 * buckets ("now", "yesterday") and the absolute date already read correctly,
 * so only the numeric ones take it.
 */
export function openedLabel(at: number | undefined, now: number): string {
  if (at === undefined) return "";
  const short = formatRelativeTime(at, now);
  if (short === "") return "";
  if (/^\d+[mhd]$/.test(short)) return `opened ${short} ago`;
  return `opened ${short}`;
}

function CheckMark(): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="text-accent-700"
    >
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}

export function WorkspaceList(props: WorkspaceListProps): JSX.Element {
  const { workspaces, selectedWs, onSelectWs, onLeaveTop } = props;
  const now = props.now ?? Date.now();
  const nodeRefs = useRef<Map<string, HTMLElement>>(new Map());

  /** ws → epoch ms of its last open, for the right-hand column. */
  const openedAt = new Map<string, number>();
  for (const row of props.recent ?? []) {
    const existing = openedAt.get(row.ws);
    if (existing === undefined || row.at > existing) openedAt.set(row.ws, row.at);
  }

  const byWs = new Map(workspaces.map((w) => [w.ws, w] as const));
  const recentRows: SwitcherRow[] = [];
  const seenRecent = new Set<string>();
  for (const record of props.recent ?? []) {
    if (recentRows.length >= RECENT_ROWS) break;
    if (seenRecent.has(record.ws)) continue;
    const summary = byWs.get(record.ws);
    if (summary === undefined) continue;
    seenRecent.add(record.ws);
    recentRows.push({ summary, key: `recent:${summary.ws}` });
  }

  const ownedRows: SwitcherRow[] = [];
  const sharedRows: SwitcherRow[] = [];
  for (const summary of workspaces) {
    if (seenRecent.has(summary.ws)) continue;
    const row: SwitcherRow = { summary, key: `all:${summary.ws}` };
    if (summary.access === "shared") sharedRows.push(row);
    else ownedRows.push(row);
  }

  // The flat render order — also the arrow-key order, so what the eye walks
  // and what the keyboard walks can never drift apart.
  const rows: SwitcherRow[] = [...recentRows, ...ownedRows, ...sharedRows];

  const [activeKey, setActiveKey] = useState<string>(rows[0]?.key ?? "");
  const markedKey = props.markFirst === true ? rows.find((r) => isOpenable(r.summary))?.key : undefined;
  const rowKeys = rows.map((r) => r.key);
  const clampedActive = rowKeys.includes(activeKey) ? activeKey : (rowKeys[0] ?? "");

  useEffect(() => {
    if (clampedActive !== activeKey && clampedActive !== "") {
      setActiveKey(clampedActive);
    }
  }, [clampedActive, activeKey]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      const currentIndex = rows.findIndex((r) => r.key === clampedActive);
      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          const next = rows[currentIndex + 1];
          if (next) {
            setActiveKey(next.key);
            nodeRefs.current.get(next.key)?.focus();
          }
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          const prev = rows[currentIndex - 1];
          if (prev) {
            setActiveKey(prev.key);
            nodeRefs.current.get(prev.key)?.focus();
          } else {
            onLeaveTop?.();
          }
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          const current = rows[currentIndex];
          if (current !== undefined && isOpenable(current.summary)) {
            onSelectWs(current.summary.ws);
          }
          break;
        }
        default:
          break;
      }
    },
    [rows, clampedActive, onSelectWs, onLeaveTop]
  );

  function renderRow(row: SwitcherRow): JSX.Element {
    const workspace = row.summary;
    const interactive = isOpenable(workspace);
    const isSelected = workspace.ws === selectedWs;
    const isFocused = clampedActive === row.key;
    const name = workspaceDisplayName(workspace);
    const opened = openedLabel(openedAt.get(workspace.ws), now);
    const waiting = props.waitingCount ?? 0;
    const capability = capabilityLabel(workspace);

    return (
      <li key={row.key} role="option" aria-selected={isSelected} aria-disabled={!interactive}>
        <button
          type="button"
          tabIndex={isFocused ? 0 : -1}
          ref={(el) => {
            if (el) {
              nodeRefs.current.set(row.key, el);
            } else {
              nodeRefs.current.delete(row.key);
            }
          }}
          onClick={() => {
            if (!interactive) return;
            onSelectWs(workspace.ws);
            setActiveKey(row.key);
          }}
          onKeyDown={handleKeyDown}
          aria-disabled={!interactive}
          title={workspace.path}
          // Board .prow: 40px minimum, 14px gutter, the selected row in the
          // accent tint rather than a gray that vanishes at a glance.
          data-dm-enter-opens={markedKey === row.key ? "" : undefined}
          className={`flex min-h-[44px] w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400 ${
            !interactive
              ? "cursor-not-allowed bg-zinc-50 text-zinc-400"
              : isSelected || markedKey === row.key
                ? "cursor-pointer bg-accent-100"
                : "cursor-pointer hover:bg-zinc-100"
          }`}
        >
          <WorkspaceTile ws={workspace.ws} name={name} className="h-7 w-7" />
          <span
            className={`min-w-0 truncate font-medium ${
              isSelected ? "text-accent-700" : "text-zinc-800"
            }`}
          >
            {name}
          </span>
          {/* The current workspace's "Waiting on you" count, in the switcher
              so the number is visible from anywhere in the app. Never on a row
              you are not in: the inbox sweep is per-workspace. */}
          {isSelected && waiting > 0 ? (
            <span className="inline-flex h-[22px] shrink-0 items-center rounded-full bg-accent-100 px-2.5 text-[11px] font-semibold text-accent-700">
              {`${waiting} waiting`}
            </span>
          ) : null}
          {!interactive ? (
            <span
              role="status"
              className="shrink-0 rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-medium text-zinc-600"
            >
              {workspace.availability === "attaching" ? "Attaching…" : "Unavailable"}
            </span>
          ) : null}
          {/* Meaning carried by the word itself, never by color alone. */}
          {capability !== null ? (
            <span
              data-dm-workspace-capability={workspace.workspaceCapability}
              className="shrink-0 rounded border border-zinc-300 px-1 py-px text-[10px] font-medium text-zinc-500"
            >
              {capability}
            </span>
          ) : null}
          {opened !== "" ? (
            <span className="ml-auto shrink-0 text-[12px] text-zinc-500">{opened}</span>
          ) : null}
          {isSelected ? (
            <span className={`flex h-4 w-4 shrink-0 items-center justify-center ${opened === "" ? "ml-auto" : ""}`}>
              <CheckMark />
            </span>
          ) : null}
        </button>
      </li>
    );
  }

  /** Board `.mh`: a sentence-case group heading (shared `.dm-section-label`, #771), never an option. */
  function heading(text: string): JSX.Element {
    return (
      <li
        role="presentation"
        className="dm-section-label px-2 pb-1 pt-2.5"
      >
        {text}
      </li>
    );
  }

  return (
    <ul role="listbox" aria-label="Workspaces" className="m-0 list-none px-1.5 py-0">
      {recentRows.length > 0 ? heading("Recent") : null}
      {recentRows.map(renderRow)}
      {ownedRows.length > 0 ? heading(`All workspaces · ${props.totalCount ?? workspaces.length}`) : null}
      {ownedRows.map(renderRow)}
      {sharedRows.length > 0 ? heading("Limited access") : null}
      {sharedRows.map(renderRow)}
    </ul>
  );
}
