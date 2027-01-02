// Combined workspace/document tree navigator (WEB-007).
//
// Implements the WAI-ARIA tree pattern:
//   - role="tree" on the container
//   - role="treeitem" per node (workspace, folder, or leaf)
//   - role="group" for a node's children
//   - aria-expanded on workspace and folder nodes
//   - aria-level (1-based depth), aria-selected on leaves
//   - A single roving tabindex — exactly one node has tabIndex={0}
//   - Arrow/Enter/Space keyboard support per WAI-ARIA tree pattern
//
// ONE DELIBERATE DEPARTURE from the strict tree pattern: every row carries a
// nested "⋯" button opening its own actions menu (epic #406 Phase 3, replacing
// the hover-revealed per-action buttons of issue #313). A treeitem containing
// an interactive control is technically treegrid territory; every real file
// tree does it anyway. The button is tabbable only while its own row holds the
// roving tabindex, and Shift+F10 / the ContextMenu key on a focused row opens
// the same menu — so the actions are reachable without a mouse and without
// flooding the tab order. See "the per-row ⋯ overflow menu" below for why the
// MENU is a sibling of the treeitem rather than a child of it.
//
// State model:
//   - expanded: ReadonlySet<string> in ProtectedShell — keyed by:
//       ws id          (top-level workspace rows, e.g. "01WSABC...")
//       `${ws}::folder::${folderPath}`  (nested folder rows, composite-keyed
//           so two workspaces with the same relative folder path — e.g. both
//           have "specs" — expand/collapse independently). NFR §66 cross-ws
//           bleed is prevented by this namespace; the focus/roving keys
//           use the same `${ws}::folder::${path}` form.
//   - selectedDoc: { ws, path } | null also in ProtectedShell.
//   - activeNodeKey: local component state — the key of the node that owns
//     tabIndex={0}; clamped to visible-node list each render so a collapse can't
//     strand focus on a hidden node.
//
// Rendering path per workspace docs-store status:
//   idle/loading  → DocsLoading (reused from workspace-screens.tsx)
//   failed        → ListErrorView (reused; node-scoped inside the ws group only)
//   loaded + empty → NoDocumentsEmptyState (reused; success state, never error)
//   loaded + docs → buildDocTree(docs) → recursive folder/leaf nodes
//   loaded + nextCursor → "more remain" affordance (Load more) + built leaves
//
// Reuse map:
//   SyncStateBadge, DocsLoading, ListErrorView, NoDocumentsEmptyState,
//   formatModifiedAt — workspace-screens.tsx.
//   buildDocTree, visibleNodes — doc-tree.ts.
//   useDocs — use-docs.ts (subscribes to a per-ws DocsStore).
//
// Copy rules (from WEB-007 NFRs):
//   - Sync-off is a calm first-class state — SyncStateBadge carries a text
//     label (never color alone, §74). Never red/amber/role="alert" for sync-off.
//   - Git vocabulary (commit/branch/sha/oid) is never user-facing.
//   - Folder/document names are rendered in the DOM only — never in telemetry.

import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { docFormatForPath } from "@draftmesh/contracts";
import type { DocTreeStore } from "../workspaces/doc-tree-store";
import type { DocsStore } from "../workspaces/docs-store";
import { useDocs } from "../workspaces/use-docs";
import {
  buildDocTree,
  fileNameOfPath,
  filterDocs,
  visibleNodes,
  type TreeFolderNode,
  type TreeLeafNode,
  type TreeNode,
} from "../workspaces/doc-tree";
import type { FileTreeLabels } from "../workspaces/file-tree-prefs";
import { HighlightedText, queryWords } from "./highlighted-text";
import { workspaceDisplayName } from "../workspaces/workspace-label";
import {
  BracesIcon,
  DocIcon,
  DriveIcon,
  GlobeIcon,
} from "./icons";
import {
  DocsLoading,
  ListErrorView,
  NoDocumentsEmptyState,
  SyncStateBadge,
  formatModifiedAt,
} from "./workspace-screens";

// ---------------------------------------------------------------------------
// Epic #406 Phase 3 — the per-row "⋯" overflow menu
// ---------------------------------------------------------------------------
//
// The row actions used to be hover-revealed icon buttons sitting INSIDE the
// row. Two problems the board's `treeRow()` fixes with one control: a folder
// row carried two of them (three decisions per row at 13px), and a control you
// have to hover to find has not been placed, it has been hidden.
//
// One "⋯" per row, then, opening a real `role="menu"`.
//
// THE MENU IS A SIBLING OF THE treeitem, NEVER A CHILD. The row div carries
// `onClick={toggle}` and the tree's `onKeyDown` — a menu nested inside it would
// collapse the folder on every item click and would move the tree's roving
// focus on every ArrowDown inside the menu. As a sibling nothing bubbles into
// the row at all, and the old `stopPropagation` wiring disappears with it. The
// "⋯" button itself does still live in the row (that is where it belongs
// visually), so that one control keeps its stopPropagation.
//
// Arrow keys INSIDE the menu deliberately do NOT bubble — the exact inverse of
// the old row buttons, where arrows bubbled so a keyboard user tabbing onto a
// link was not stranded on it. A menu is not a place you pass through.

// ---------------------------------------------------------------------------
// What the Files pane adds to a row
// ---------------------------------------------------------------------------
//
// Read by the rows through a context rather than threaded as props: FolderNode
// is recursive, and every one of these would pass through it unchanged. The
// defaults draw the plain tree.

export interface TreeRowExtras {
  /** What a document's row shows: its title, or its file name. */
  labels: FileTreeLabels;
  /** The words of the pane's filter, marked in the rows that match. */
  filterWords: readonly string[];
  pinned: ReadonlySet<string>;
  /** Omitted: no "Pin" item. */
  onTogglePin?: (path: string) => void;
  /** Move a document into a folder ("" is the top level). Omitted: rows can't be dragged. */
  onMoveDoc?: (ws: string, path: string, folder: string) => void;
  /** "Move to…": ask for the folder. Omitted: no such item. */
  onRequestMove?: (ws: string, path: string) => void;
  /** How many things in each document are waiting on this person. */
  waiting: ReadonlyMap<string, number>;
}

const NO_EXTRAS: TreeRowExtras = {
  labels: "names",
  filterWords: [],
  pinned: new Set(),
  waiting: new Map(),
};

export const TreeRowExtrasContext = createContext<TreeRowExtras>(NO_EXTRAS);

/** The drag in progress: what is held, and the folder it is over. */
interface TreeDrag {
  over: string | null;
  start: (e: DragEvent<HTMLElement>, path: string) => void;
  end: () => void;
  /** Handlers that make an element a way into `folder`. */
  into: (folder: string) => {
    onDragOver: (e: DragEvent<HTMLElement>) => void;
    onDrop: (e: DragEvent<HTMLElement>) => void;
  };
}

const TreeDragContext = createContext<TreeDrag | null>(null);

/** The text of a document's row. A missing or blank title falls back to the file name. */
export function treeLabel(doc: { path: string; title?: string }, name: string, labels: FileTreeLabels): string {
  const title = labels === "titles" ? doc.title?.trim() : undefined;
  return title === undefined || title === "" ? name : title;
}

const parentFolder = (path: string): string => {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
};

function WaitingBadge(props: { id: string; count: number }): JSX.Element {
  const label = `${props.count} waiting on you`;
  return (
    <span
      id={props.id}
      role="img"
      aria-label={label}
      title={label}
      data-dm-row-waiting=""
      className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center self-center rounded-full bg-accent-200 px-1.5 text-[11px] font-semibold tabular-nums text-accent-700"
    >
      {props.count}
    </span>
  );
}

/** One faint line per ancestor, under that ancestor's chevron. */
function IndentGuides(props: { level: number }): JSX.Element | null {
  if (props.level <= 1) return null;
  return (
    <>
      {Array.from({ length: props.level - 1 }, (_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 w-px bg-zinc-200"
          style={{ left: `${i * 14 + 14}px` }}
        />
      ))}
    </>
  );
}

const rowIndent = (level: number): { paddingLeft: string } => ({ paddingLeft: `${(level - 1) * 14 + 7}px` });

/** One row of the "⋯" menu. `href` makes it a link, otherwise a button. */
interface RowMenuItem {
  key: string;
  /** Visible text. The accessible name is `ariaLabel`, which names the row. */
  label: string;
  ariaLabel: string;
  /** Name of the data hook, e.g. "data-dm-copy-folder-link". */
  dataAttr: string;
  /** Its value — always the row's path. */
  dataValue: string;
  /** Present ⇒ rendered as an `<a target="_blank">`. */
  href?: string;
  onSelect?: () => void;
  /** Draw a separator above this item (issue #1648: "Delete…" sits apart). */
  separatorBefore?: boolean;
}

function MoreIcon(props: { className?: string }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className={props.className}
      fill="currentColor"
      stroke="none"
    >
      <circle cx="3.5" cy="8" r="1.1" />
      <circle cx="8" cy="8" r="1.1" />
      <circle cx="12.5" cy="8" r="1.1" />
    </svg>
  );
}

const ROW_MENU_BUTTON_CLASSES =
  "ml-auto inline-flex h-[22px] shrink-0 overflow-hidden items-center justify-center rounded-md text-zinc-500 transition-opacity hover:bg-zinc-200 hover:text-zinc-900 focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

function RowMenuButton(props: {
  /** The row's display name — the button is named after it. */
  name: string;
  /** The row's path — the data hook's value. */
  path: string;
  open: boolean;
  /** Roving tabindex: tabbable only while its own row owns the tree's tab stop. */
  isFocused: boolean;
  /** `aria-expanded` promises toggle semantics — so a click really toggles. */
  onToggle: () => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}): JSX.Element {
  return (
    <button
      type="button"
      data-dm-row-menu={props.path}
      ref={props.buttonRef}
      aria-haspopup="menu"
      aria-expanded={props.open}
      aria-label={`More actions for ${props.name}`}
      title="More actions"
      tabIndex={props.isFocused ? 0 : -1}
      onClick={(e) => {
        // The row toggles/opens on click; opening its menu must not also do
        // that. (The MENU's own items need no such guard — they are rendered
        // outside the row entirely.)
        e.stopPropagation();
        props.onToggle();
      }}
      onKeyDown={(e) => {
        // Enter/Space are the row's "toggle"/"open" keys; on this button they
        // are "open the menu" and nothing else. Arrows still bubble so the
        // button is not a dead end for a keyboard user who tabbed onto it.
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      }}
      // `group-focus-within`, not just `focus`: arrowing onto a row puts focus
      // on the treeitem DIV, and a "⋯" that only appeared when IT was focused
      // would leave the keyboard gesture (Shift+F10) with nothing advertising
      // it — hidden rather than placed, the finding this control replaced.
      className={`${ROW_MENU_BUTTON_CLASSES} ${
        props.open
          ? "w-[22px] opacity-100"
          : // No width while hidden, so a long title gets the whole row.
            "w-0 opacity-0 group-hover:w-[22px] group-hover:opacity-100 group-focus-within:w-[22px] group-focus-within:opacity-100"
      }`}
    >
      <MoreIcon className="h-3.5 w-3.5" />
    </button>
  );
}

function RowMenu(props: {
  name: string;
  items: readonly RowMenuItem[];
  /**
   * The "⋯" that opened this menu. Excluded from the outside-pointerdown
   * check, or a second click on it would CLOSE (on pointerdown) and REOPEN (on
   * the click that follows) — `aria-expanded` promising a toggle that could
   * never reach false. jsdom dispatches no pointerdown, so only a real browser
   * or a test that fires both ever sees it.
   */
  ownerRef: React.MutableRefObject<HTMLButtonElement | null>;
  /** Where a right-click asked for the menu; null hangs it under the "⋯". */
  at: { x: number; y: number } | null;
  /** `true` ⇒ put focus back on the row (Escape, or an item was chosen). */
  onClose: (returnFocusToRow: boolean) => void;
}): JSX.Element {
  const { items, onClose, ownerRef, at } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLElement>>(new Map());

  // Fixed, so the pane's scroller never clips it, and turned upward when there
  // is no room below. Measured before paint, and before the focus effect.
  useLayoutEffect(() => {
    const menu = containerRef.current;
    if (menu === null) return;
    const size = menu.getBoundingClientRect();
    const owner = ownerRef.current?.getBoundingClientRect();
    const below = at?.y ?? (owner === undefined ? 0 : owner.bottom + 2);
    const above = at?.y ?? (owner === undefined ? 0 : owner.top - 2);
    const left = at?.x ?? (owner === undefined ? 0 : owner.right - size.width);
    const top = below + size.height > window.innerHeight - 8 ? above - size.height : below;
    menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - size.width - 8))}px`;
    menu.style.top = `${Math.max(8, top)}px`;
  }, [at, ownerRef]);

  // The row it belongs to moves away under a scroll, so the menu goes too.
  useEffect(() => {
    const onScroll = (e: Event): void => {
      if (e.target instanceof Node && e.target.contains(ownerRef.current)) onClose(false);
    };
    document.addEventListener("scroll", onScroll, true);
    return () => document.removeEventListener("scroll", onScroll, true);
  }, [onClose, ownerRef]);

  // Opening a menu moves focus into it — otherwise the keyboard user who
  // pressed Shift+F10 is left standing on a row with an open menu they cannot
  // reach.
  useEffect(() => {
    itemRefs.current.get(0)?.focus();
  }, []);

  // A click anywhere else retires the menu WITHOUT stealing focus back: the
  // user is already going somewhere.
  useEffect(() => {
    function onPointerDown(e: Event): void {
      const target = e.target;
      if (target instanceof Node && containerRef.current?.contains(target) === true) return;
      if (target instanceof Node && ownerRef.current?.contains(target) === true) return;
      onClose(false);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose, ownerRef]);

  function move(from: number, delta: number): void {
    if (items.length === 0) return;
    const next = (from + delta + items.length) % items.length;
    itemRefs.current.get(next)?.focus();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLElement>, index: number): void {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        e.stopPropagation();
        move(index, 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        e.stopPropagation();
        move(index, -1);
        break;
      case "Home":
        e.preventDefault();
        e.stopPropagation();
        move(-1, 1);
        break;
      case "End":
        e.preventDefault();
        e.stopPropagation();
        move(0, -1);
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
        break;
      case "Tab":
        // Let the browser move on, but the menu must not survive it.
        onClose(false);
        break;
      default:
        break;
    }
  }

  const itemClasses =
    "flex h-[36px] w-full items-center gap-2 whitespace-nowrap px-3 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 focus:bg-zinc-100 focus:outline-none";

  return (
    <div
      ref={containerRef}
      role="menu"
      aria-label={`Actions for ${props.name}`}
      className="fixed z-50 min-w-[190px] rounded-lg border border-zinc-200 bg-white py-1 shadow-lg"
    >
      {items.map((item, index) => {
        // The row's own data hook (`data-dm-copy-folder-link`, …) travels with
        // the menu item, so every caller that used to find the hover button
        // finds the same attribute one gesture deeper.
        const dataProps: Record<string, string> = { [item.dataAttr]: item.dataValue };
        const setRef = (el: HTMLElement | null): void => {
          if (el === null) itemRefs.current.delete(index);
          else itemRefs.current.set(index, el);
        };
        if (item.href !== undefined) {
          return (
            // A real link, not a button calling window.open: middle-click,
            // ⌘/Ctrl-click, "Open link in new window" and "Copy link address"
            // all come free and no popup blocker eats it.
            <a
              key={item.key}
              {...dataProps}
              ref={setRef}
              role="menuitem"
              tabIndex={-1}
              aria-label={item.ariaLabel}
              className={itemClasses}
              onKeyDown={(e) => handleKeyDown(e, index)}
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => onClose(true)}
            >
              {item.label}
            </a>
          );
        }
        return (
          <Fragment key={item.key}>
          {item.separatorBefore === true ? <div role="separator" className="my-1 h-px bg-zinc-200" /> : null}
          <button
            {...dataProps}
            ref={setRef}
            role="menuitem"
            tabIndex={-1}
            aria-label={item.ariaLabel}
            className={itemClasses}
            onKeyDown={(e) => handleKeyDown(e, index)}
            type="button"
            onClick={() => {
              item.onSelect?.();
              onClose(true);
            }}
          >
            {item.label}
          </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * Shift+F10 / the ContextMenu key on a focused row — the platform gesture for
 * "open this thing's menu", and the half that makes the "⋯" genuinely
 * keyboard-reachable rather than merely tabbable.
 */
function isRowMenuKey(e: KeyboardEvent<HTMLElement>): boolean {
  return (e.key === "F10" && e.shiftKey) || e.key === "ContextMenu";
}

/**
 * Epic #406 Phase 3: the manual-copy fallback now renders UNDER THE ROW whose
 * link was copied, not at the bottom of the Files pane. A strip 400px away
 * from the gesture that produced it reads as a pane-level error.
 */
function CopyLinkFallback(props: {
  url: string;
  /** "Folder link" / "Document link" — the field names what it holds. */
  fieldLabel: string;
  onDismiss?: () => void;
}): JSX.Element {
  return (
    <div
      role="status"
      aria-live="polite"
      data-dm-copy-folder-link-fallback
      className="mx-2 my-1 rounded-lg border border-zinc-200 bg-zinc-50 p-2 text-[11px] text-zinc-700"
    >
      <p>Clipboard unavailable — copy this link:</p>
      <input
        type="text"
        readOnly
        value={props.url}
        aria-label={props.fieldLabel}
        onFocus={(e) => e.currentTarget.select()}
        className="mt-1 w-full rounded border border-zinc-300 bg-white px-1 py-0.5 font-mono text-[10px] text-zinc-800"
      />
      <button
        type="button"
        onClick={props.onDismiss}
        aria-label="Dismiss"
        className="mt-1 text-[11px] font-medium text-zinc-500 hover:text-zinc-700"
      >
        Dismiss
      </button>
    </div>
  );
}

/** The two Phase-3 props every row-bearing component threads down unchanged. */
interface RowFallbackProps {
  copyLinkFallback?: { path: string; url: string } | null;
  onDismissCopyLinkFallback?: () => void;
}

// ---------------------------------------------------------------------------
// Internal leaf row
// ---------------------------------------------------------------------------

interface LeafRowProps extends RowFallbackProps {
  node: TreeLeafNode;
  ws: string;
  level: number;
  isSelected: boolean;
  /** Whether this node is the roving-tabindex active node. */
  isFocused: boolean;
  nodeRef: (el: HTMLElement | null) => void;
  onOpen: (ws: string, path: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  /**
   * Deep link to this document — powers the "Open in a new tab" row action.
   * Omitted means the affordance isn't rendered at all (never a disabled one),
   * the same rule the folder-row actions follow.
   */
  docHref?: (ws: string, path: string) => string;
  /** "Copy link" — omitted means the affordance isn't rendered. */
  onCopyDocLink?: (ws: string, path: string) => void;
  /**
   * Issue #1648: "Delete…", the menu's last row, after a separator. Omitted
   * means the caller may not delete here (or the host has no document
   * delete) and the row is absent, never disabled. It only ASKS: the shell
   * owns the confirmation.
   */
  onDeleteDoc?: (ws: string, path: string) => void;
  /**
   * Issue #1734: "Rename…", above the separator that sets "Delete…" apart.
   * Omitted means the caller may not rename here and the row is absent,
   * never disabled. It only ASKS: the shell owns the dialog.
   */
  onRenameDoc?: (ws: string, path: string) => void;
  /** Make this row the roving-tabindex holder (opening its menu does). */
  onActivateRow?: (key: string) => void;
}

function LeafRow(props: LeafRowProps): JSX.Element {
  // The row's accessible name is its own text, never the "More actions for …"
  // button that now sits inside it (#406 phase 3): without aria-labelledby the
  // treeitem's name is computed from ALL its content, so a screen reader read
  // "README.md Sep 25 More actions for README.md" for every row.
  const labelId = useId();
  const {
    node,
    ws,
    level,
    isSelected,
    isFocused,
    nodeRef,
    onOpen,
    onKeyDown,
    docHref,
    onCopyDocLink,
    onDeleteDoc,
    onRenameDoc,
    onActivateRow,
    copyLinkFallback,
    onDismissCopyLinkFallback,
  } = props;
  const doc = node.doc;
  const extras = useContext(TreeRowExtrasContext);
  const drag = useContext(TreeDragContext);
  const label = treeLabel(doc, node.name, extras.labels);
  const waiting = extras.waiting.get(node.path) ?? 0;
  // A row the filter kept for the name it isn't showing shows that name too.
  const otherName = label === node.name ? doc.title?.trim() : node.name;
  const matchedElsewhere =
    extras.filterWords.length > 0 &&
    otherName !== undefined &&
    !extras.filterWords.every((w) => label.toLowerCase().includes(w.toLowerCase()));
  const nodeKey = `${ws}::leaf::${node.path}`;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const rowElRef = useRef<HTMLElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  const items: RowMenuItem[] = [];
  if (extras.onTogglePin !== undefined) {
    const pinned = extras.pinned.has(node.path);
    items.push({
      key: "pin",
      label: pinned ? "Unpin" : "Pin to top",
      ariaLabel: pinned ? `Unpin ${node.name}` : `Pin ${node.name} to the top`,
      dataAttr: "data-dm-pin-doc",
      dataValue: node.path,
      onSelect: () => extras.onTogglePin?.(node.path),
    });
  }
  if (onCopyDocLink !== undefined) {
    items.push({
      key: "copy-link",
      label: "Copy link",
      ariaLabel: `Copy link to ${node.name}`,
      dataAttr: "data-dm-copy-doc-link",
      dataValue: node.path,
      onSelect: () => onCopyDocLink(ws, node.path),
    });
  }
  if (docHref !== undefined) {
    items.push({
      key: "open-new-tab",
      label: "Open in a new tab",
      ariaLabel: `Open ${node.name} in a new tab`,
      dataAttr: "data-dm-open-new-tab",
      dataValue: node.path,
      href: docHref(ws, node.path),
    });
  }
  if (onRenameDoc !== undefined) {
    items.push({
      key: "rename",
      label: "Rename…",
      ariaLabel: `Rename ${node.name}…`,
      dataAttr: "data-dm-rename-doc",
      dataValue: node.path,
      onSelect: () => onRenameDoc(ws, node.path),
    });
  }
  if (extras.onRequestMove !== undefined) {
    items.push({
      key: "move",
      label: "Move to…",
      ariaLabel: `Move ${node.name} to another folder…`,
      dataAttr: "data-dm-move-doc",
      dataValue: node.path,
      onSelect: () => extras.onRequestMove?.(ws, node.path),
    });
  }
  if (onDeleteDoc !== undefined) {
    items.push({
      key: "delete",
      label: "Delete…",
      ariaLabel: `Delete ${node.name}…`,
      dataAttr: "data-dm-delete-doc",
      dataValue: node.path,
      separatorBefore: items.length > 0,
      onSelect: () => onDeleteDoc(ws, node.path),
    });
  }

  function openMenu(at: { x: number; y: number } | null = null): void {
    onActivateRow?.(nodeKey);
    setMenuAt(at);
    setMenuOpen(true);
  }

  function toggleMenu(): void {
    onActivateRow?.(nodeKey);
    setMenuAt(null);
    setMenuOpen((prev) => !prev);
  }

  function closeMenu(returnFocusToRow: boolean): void {
    setMenuOpen(false);
    if (returnFocusToRow) rowElRef.current?.focus();
  }

  // Hover tooltip: the full workspace-relative path (the row itself shows only
  // the filename) plus whichever timestamps the daemon supplied. Optional
  // fields are omitted line-by-line — a missing one never leaves a dangling
  // label. Multi-line via "\n", which title attributes render as such.
  const tooltip = [
    label === node.name ? null : label,
    node.path,
    doc.createdAt !== undefined ? `Created ${formatModifiedAt(doc.createdAt)}` : null,
    doc.modifiedAt !== undefined ? `Modified ${formatModifiedAt(doc.modifiedAt)}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
  return (
    <li role="none">
      {/* `role="none"` is NOT decoration. The tree's groups must OWN their
          treeitems directly (WAI-ARIA required-owned-elements); this wrapper
          exists only to be the positioning context for the "⋯" menu that is
          a SIBLING of the row, so it has to be transparent to assistive tech.
          Without it, a generic div sits between the group and the treeitem and
          the tree stops owning its items. */}
      <div role="none" className="relative">
      <div
        role="treeitem"
        aria-labelledby={`${labelId}-name ${labelId}-date${waiting > 0 ? ` ${labelId}-waiting` : ""}`}
        title={tooltip}
        aria-level={level}
        aria-selected={isSelected}
        tabIndex={isFocused ? 0 : -1}
        ref={(el) => {
          rowElRef.current = el;
          nodeRef(el);
        }}
        onClick={() => onOpen(ws, node.path)}
        onContextMenu={(e) => {
          if (items.length === 0) return;
          e.preventDefault();
          openMenu({ x: e.clientX, y: e.clientY });
        }}
        draggable={extras.onMoveDoc !== undefined}
        onDragStart={(e) => drag?.start(e, node.path)}
        onDragEnd={() => drag?.end()}
        {...drag?.into(parentFolder(node.path))}
        onKeyDown={(e) => {
          if (items.length > 0 && isRowMenuKey(e)) {
            e.preventDefault();
            e.stopPropagation();
            openMenu();
            return;
          }
          if (e.key === "F2" && onRenameDoc !== undefined) {
            e.preventDefault();
            onRenameDoc(ws, node.path);
            return;
          }
          onKeyDown(e);
        }}
        className="group flex min-h-[30px] cursor-pointer items-center justify-between gap-1.5 rounded-md py-1 pr-1 text-left hover:bg-zinc-200/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400 aria-selected:bg-accent-200"
        style={rowIndent(level)}
      >
        {/* Document icon (decorative) — HTML, JSON and Google reference docs
            get distinct glyphs, since they behave differently: HTML is
            view/code only (never editable as prose), JSON is a data store
            with no markers, and a reference is a pointer into Google Drive. */}
        <span aria-hidden="true" className="shrink-0 self-center text-zinc-400 select-none">
          {docFormatForPath(node.path) === "html" ? (
            <GlobeIcon className="h-3.5 w-3.5" />
          ) : docFormatForPath(node.path) === "json" ? (
            <BracesIcon className="h-3.5 w-3.5" />
          ) : docFormatForPath(node.path) === "gref" ? (
            <DriveIcon className="h-3.5 w-3.5" />
          ) : (
            <DocIcon className="h-3.5 w-3.5" />
          )}
        </span>
        <span className="min-w-0 flex-1">
          {/* A selected row is tinted with Mist (accent-200) and inked from
              the same accent ramp, not from an indigo that exists nowhere
              else in the system. accent-700 rather than bare Mesh blue
              because this is 13px body-size text: the blue is 4.8:1 on paper,
              accent-700 is 7.1:1. */}
          <span id={`${labelId}-name`} className="block truncate text-[13px] text-zinc-800 group-aria-selected:font-medium group-aria-selected:text-accent-700">
            <HighlightedText text={label} words={extras.filterWords} />
            {matchedElsewhere ? (
              <span className="ml-1.5 text-[12px] text-zinc-500">
                <HighlightedText text={otherName} words={extras.filterWords} />
              </span>
            ) : null}
          </span>
        </span>
        {waiting > 0 ? <WaitingBadge id={`${labelId}-waiting`} count={waiting} /> : null}
        {/* Modified date only — byte size was noise at this width, and the
            row's title tooltip carries the fuller picture. Omitted entirely
            when the daemon didn't supply a timestamp. */}
        <span id={`${labelId}-date`} className="shrink-0 text-[11px] tabular-nums text-zinc-400">
          {doc.modifiedAt !== undefined ? formatModifiedAt(doc.modifiedAt) : null}
        </span>
        {/* The one row action. A row with nothing to offer gets no button at
            all: absent, never present-and-disabled. */}
        {items.length > 0 ? (
          <span className="flex shrink-0 self-center items-center">
            <RowMenuButton
              name={node.name}
              path={node.path}
              open={menuOpen}
              isFocused={isFocused}
              onToggle={toggleMenu}
              buttonRef={(el) => {
                menuButtonRef.current = el;
              }}
            />
          </span>
        ) : null}
      </div>
      <IndentGuides level={level} />
      {menuOpen ? (
        <RowMenu name={node.name} items={items} ownerRef={menuButtonRef} at={menuAt} onClose={closeMenu} />
      ) : null}
      </div>
      {copyLinkFallback != null && copyLinkFallback.path === node.path ? (
        <CopyLinkFallback
          url={copyLinkFallback.url}
          fieldLabel="Document link"
          {...(onDismissCopyLinkFallback !== undefined
            ? { onDismiss: onDismissCopyLinkFallback }
            : {})}
        />
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Internal folder node (recursive)
// ---------------------------------------------------------------------------

interface FolderNodeProps extends RowFallbackProps {
  node: TreeFolderNode;
  level: number;
  ws: string;
  expanded: ReadonlySet<string>;
  selectedDoc: { ws: string; path: string } | null;
  activeNodeKey: string;
  nodeRefs: React.MutableRefObject<Map<string, HTMLElement>>;
  onToggle: (key: string) => void;
  onOpenDoc: (ws: string, path: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  /** "Copy link to folder" — omitted means the affordance isn't rendered. */
  onCopyFolderLink?: (ws: string, folderPath: string) => void;
  /** "New document here" — omitted means the caller may not create documents. */
  onNewDocumentHere?: (ws: string, folderPath: string) => void;
  /** Passed straight through to the leaf rows below — see LeafRowProps. */
  docHref?: (ws: string, path: string) => string;
  /** Passed straight through to the leaf rows below — see LeafRowProps. */
  onCopyDocLink?: (ws: string, path: string) => void;
  /** Passed straight through to the leaf rows below — see LeafRowProps. */
  onDeleteDoc?: (ws: string, path: string) => void;
  /** Passed straight through to the leaf rows below — see LeafRowProps. */
  onRenameDoc?: (ws: string, path: string) => void;
  /** Make a row the roving-tabindex holder (opening its menu does). */
  onActivateRow?: (key: string) => void;
}

function FolderNode(props: FolderNodeProps): JSX.Element {
  // Same as LeafRow: name the row by its own label, not the menu button inside it.
  const labelId = useId();
  const {
    node,
    level,
    ws,
    expanded,
    selectedDoc,
    activeNodeKey,
    nodeRefs,
    onToggle,
    onOpenDoc,
    onKeyDown,
    onCopyFolderLink,
    onNewDocumentHere,
    docHref,
    onCopyDocLink,
    onDeleteDoc,
    onRenameDoc,
    onActivateRow,
    copyLinkFallback,
    onDismissCopyLinkFallback,
  } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const rowElRef = useRef<HTMLElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  // Composite key namespaces disclosure by workspace id so two workspaces that
  // both contain a folder at the same relative path (e.g. "specs") expand and
  // collapse independently. The focus key has always used this form; the
  // disclosure check must too (WEB-007 NFR §66, cross-workspace bleed).
  const nodeKey = `${ws}::folder::${node.path}`;
  const isOpen = expanded.has(nodeKey);
  const isFocused = activeNodeKey === nodeKey;
  const extras = useContext(TreeRowExtrasContext);
  const drag = useContext(TreeDragContext);
  // An open folder's documents carry their own counts.
  let waiting = 0;
  if (!isOpen) {
    for (const [path, count] of extras.waiting) if (path.startsWith(`${node.path}/`)) waiting += count;
  }

  const items: RowMenuItem[] = [];
  if (onCopyFolderLink !== undefined) {
    items.push({
      key: "copy-folder-link",
      label: "Copy link to folder",
      ariaLabel: `Copy link to folder ${node.name}`,
      dataAttr: "data-dm-copy-folder-link",
      dataValue: node.path,
      onSelect: () => onCopyFolderLink(ws, node.path),
    });
  }
  if (onNewDocumentHere !== undefined) {
    items.push({
      key: "new-document-here",
      label: "New document here",
      ariaLabel: `New document in folder ${node.name}`,
      dataAttr: "data-dm-new-document-here",
      dataValue: node.path,
      onSelect: () => onNewDocumentHere(ws, node.path),
    });
  }

  function openMenu(at: { x: number; y: number } | null = null): void {
    onActivateRow?.(nodeKey);
    setMenuAt(at);
    setMenuOpen(true);
  }

  function toggleMenu(): void {
    onActivateRow?.(nodeKey);
    setMenuAt(null);
    setMenuOpen((prev) => !prev);
  }

  function closeMenu(returnFocusToRow: boolean): void {
    setMenuOpen(false);
    if (returnFocusToRow) rowElRef.current?.focus();
  }

  return (
    <li role="none">
      {/* Transparent to assistive tech for the same reason as the leaf row's
          wrapper above — see the comment there. */}
      <div role="none" className="relative">
      <div
        role="treeitem"
        aria-labelledby={waiting > 0 ? `${labelId} ${labelId}-waiting` : labelId}
        aria-level={level}
        aria-expanded={isOpen}
        tabIndex={isFocused ? 0 : -1}
        data-dm-folder-path={node.path}
        ref={(el) => {
          rowElRef.current = el;
          if (el) {
            nodeRefs.current.set(nodeKey, el);
          } else {
            nodeRefs.current.delete(nodeKey);
          }
        }}
        onClick={() => onToggle(nodeKey)}
        onContextMenu={(e) => {
          if (items.length === 0) return;
          e.preventDefault();
          openMenu({ x: e.clientX, y: e.clientY });
        }}
        {...drag?.into(node.path)}
        onKeyDown={(e) => {
          if (items.length > 0 && isRowMenuKey(e)) {
            e.preventDefault();
            e.stopPropagation();
            openMenu();
            return;
          }
          onKeyDown(e);
        }}
        data-dm-drop-target={drag?.over === node.path ? "" : undefined}
        className="group flex min-h-[30px] cursor-pointer items-center gap-1.5 rounded-md py-1 pr-1 text-left hover:bg-zinc-200/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400 data-[dm-drop-target]:bg-accent-100 data-[dm-drop-target]:ring-2 data-[dm-drop-target]:ring-inset data-[dm-drop-target]:ring-accent"
        style={rowIndent(level)}
      >
        {/* The chevron alone says "folder": it turns, and documents have none. */}
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className={`h-3.5 w-3.5 shrink-0 text-zinc-400 motion-safe:transition-transform ${isOpen ? "rotate-90" : ""}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m6 4 4 4-4 4" />
        </svg>
        <span id={labelId} className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-800">{node.name}</span>
        {waiting > 0 ? <WaitingBadge id={`${labelId}-waiting`} count={waiting} /> : null}
        {/* The one row action — `ml-auto` lives on the button itself. */}
        {items.length > 0 ? (
          <RowMenuButton
            name={node.name}
            path={node.path}
            open={menuOpen}
            isFocused={isFocused}
            onToggle={toggleMenu}
            buttonRef={(el) => {
              menuButtonRef.current = el;
            }}
          />
        ) : null}
      </div>
      <IndentGuides level={level} />
      {menuOpen ? (
        <RowMenu name={node.name} items={items} ownerRef={menuButtonRef} at={menuAt} onClose={closeMenu} />
      ) : null}
      </div>
      {copyLinkFallback != null && copyLinkFallback.path === node.path ? (
        <CopyLinkFallback
          url={copyLinkFallback.url}
          fieldLabel="Folder link"
          {...(onDismissCopyLinkFallback !== undefined
            ? { onDismiss: onDismissCopyLinkFallback }
            : {})}
        />
      ) : null}
      {isOpen ? (
        <ul role="group" className="list-none p-0 m-0">
          {node.children.map((child) =>
            child.kind === "folder" ? (
              <FolderNode
                key={child.path}
                node={child}
                level={level + 1}
                ws={ws}
                expanded={expanded}
                selectedDoc={selectedDoc}
                activeNodeKey={activeNodeKey}
                nodeRefs={nodeRefs}
                onToggle={onToggle}
                onOpenDoc={onOpenDoc}
                onKeyDown={onKeyDown}
                onCopyFolderLink={onCopyFolderLink}
                onNewDocumentHere={onNewDocumentHere}
                docHref={docHref}
                onCopyDocLink={onCopyDocLink}
                onDeleteDoc={onDeleteDoc}
                onRenameDoc={onRenameDoc}
                onActivateRow={onActivateRow}
                copyLinkFallback={copyLinkFallback}
                onDismissCopyLinkFallback={onDismissCopyLinkFallback}
              />
            ) : (
              <LeafRow
                key={child.path}
                node={child}
                ws={ws}
                level={level + 1}
                isSelected={selectedDoc?.ws === ws && selectedDoc.path === child.path}
                isFocused={activeNodeKey === `${ws}::leaf::${child.path}`}
                nodeRef={(el) => {
                  const key = `${ws}::leaf::${child.path}`;
                  if (el) {
                    nodeRefs.current.set(key, el);
                  } else {
                    nodeRefs.current.delete(key);
                  }
                }}
                onOpen={onOpenDoc}
                onKeyDown={onKeyDown}
                docHref={docHref}
                onCopyDocLink={onCopyDocLink}
                onDeleteDoc={onDeleteDoc}
                onRenameDoc={onRenameDoc}
                onActivateRow={onActivateRow}
                copyLinkFallback={copyLinkFallback}
                onDismissCopyLinkFallback={onDismissCopyLinkFallback}
              />
            )
          )}
        </ul>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Per-workspace subtree — subscribes to that workspace's DocsStore
// ---------------------------------------------------------------------------

interface WorkspaceSubtreeProps {
  ws: string;
  store: DocsStore;
  expanded: ReadonlySet<string>;
  selectedDoc: { ws: string; path: string } | null;
  activeNodeKey: string;
  nodeRefs: React.MutableRefObject<Map<string, HTMLElement>>;
  onToggle: (key: string) => void;
  onOpenDoc: (ws: string, path: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}

function WorkspaceSubtree(props: WorkspaceSubtreeProps): JSX.Element {
  const { ws, store, expanded, selectedDoc, activeNodeKey, nodeRefs, onToggle, onOpenDoc, onKeyDown } = props;
  const docsState = useDocs(store);

  // Render the appropriate branch for this workspace's docs-store state.
  let content: ReactNode;
  switch (docsState.status) {
    case "idle":
    case "loading":
      content = <DocsLoading />;
      break;

    case "failed":
      // Node-scoped: failure renders inside this ws's group only, never the
      // whole tree. Envelope vs unreachable distinguished by store's ListFailure.
      content = (
        <ListErrorView
          failure={docsState.failure}
          onRetry={() => void store.retry()}
        />
      );
      break;

    case "loaded": {
      if (docsState.docs.length === 0 && docsState.nextCursor === null) {
        // Empty workspace — success state, never the error path.
        content = <NoDocumentsEmptyState />;
        break;
      }
      const roots = buildDocTree(docsState.docs);
      content = (
        <>
          <ul role="group" className="list-none p-0 m-0">
            {roots.map((node) =>
              node.kind === "folder" ? (
                <FolderNode
                  key={node.path}
                  node={node}
                  level={2}
                  ws={ws}
                  expanded={expanded}
                  selectedDoc={selectedDoc}
                  activeNodeKey={activeNodeKey}
                  nodeRefs={nodeRefs}
                  onToggle={onToggle}
                  onOpenDoc={onOpenDoc}
                  onKeyDown={onKeyDown}
                />
              ) : (
                <LeafRow
                  key={node.path}
                  node={node}
                  ws={ws}
                  level={2}
                  isSelected={selectedDoc?.ws === ws && selectedDoc.path === node.path}
                  isFocused={activeNodeKey === `${ws}::leaf::${node.path}`}
                  nodeRef={(el) => {
                    const key = `${ws}::leaf::${node.path}`;
                    if (el) {
                      nodeRefs.current.set(key, el);
                    } else {
                      nodeRefs.current.delete(key);
                    }
                  }}
                  onOpen={onOpenDoc}
                  onKeyDown={onKeyDown}
                />
              )
            )}
          </ul>
          {/* Mid-load failure banner (NFR §67 "never discard-to-empty"):
              when page N fails after page 1..N-1 succeeded, keep the partial
              subtree above and surface a node-scoped retry here. The full-page
              ListErrorView is reused so the error copy is consistent. */}
          {docsState.loadMoreFailure !== undefined ? (
            <ListErrorView
              failure={docsState.loadMoreFailure}
              onRetry={() => void store.retry()}
            />
          ) : null}
          {/* Remaining pages drain automatically (the store follows the cursor
              to exhaustion), so this is a passive progress line, not a control.
              Still shown rather than nothing: §67 forbids silently truncating,
              and the tree is interactive while the rest streams in. Hidden when
              a loadMoreFailure is active (retry takes precedence). */}
          {docsState.nextCursor !== null && docsState.loadMoreFailure === undefined ? (
            <div className="px-3 py-2 text-center">
              <p role="status" className="text-xs text-zinc-500">
                Loading the rest of the documents…
              </p>
            </div>
          ) : null}
        </>
      );
      break;
    }
  }

  return <>{content}</>;
}

// ---------------------------------------------------------------------------
// Roving-tabindex key helpers
// ---------------------------------------------------------------------------

/**
 * Build the flat visible-node list for keyboard navigation across all
 * workspace subtrees. Workspace row nodes are keyed as "ws::{ws}" and always
 * appear; folder/leaf nodes appear only when their ancestors are expanded.
 *
 * Each entry: { key, parentWs? }
 * The key uniquely identifies a node in the DOM.
 */
interface VisibleEntry {
  key: string;
  /** For a workspace row, undefined. */
  ws: string;
  kind: "ws" | "folder" | "leaf";
  /** For folders: the folder path (needed for ArrowRight expand). */
  folderPath?: string;
  /** For leaves: the doc path (needed for Enter/Space open). */
  docPath?: string;
  /** For ws rows: the workspace id. */
  wsId?: string;
  /** Workspace rows remain focusable while boot-attaching, but inert. */
  available?: boolean;
}

function buildVisibleList(
  workspaces: WorkspaceSummary[],
  expanded: ReadonlySet<string>,
  wsRoots: Map<string, TreeNode[]>
): VisibleEntry[] {
  const entries: VisibleEntry[] = [];

  for (const workspace of workspaces) {
    // Workspace row itself is always visible.
    entries.push({
      key: `ws::${workspace.ws}`,
      ws: workspace.ws,
      kind: "ws",
      wsId: workspace.ws,
      available: workspace.availability === "available",
    });

    if (workspace.availability !== "available" || !expanded.has(workspace.ws)) continue;

    // Walk this workspace's tree nodes using visibleNodes(), which respects the
    // expanded-set for nested folders. Pass the composite key so folder
    // disclosure lookup matches the form used everywhere else (NFR §66).
    const roots = wsRoots.get(workspace.ws) ?? [];
    const flat = visibleNodes(roots, (folderPath) =>
      expanded.has(`${workspace.ws}::folder::${folderPath}`)
    );
    for (const { node } of flat) {
      if (node.kind === "folder") {
        entries.push({
          key: `${workspace.ws}::folder::${node.path}`,
          ws: workspace.ws,
          kind: "folder",
          folderPath: node.path,
        });
      } else {
        entries.push({
          key: `${workspace.ws}::leaf::${node.path}`,
          ws: workspace.ws,
          kind: "leaf",
          docPath: node.path,
        });
      }
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// DocumentTree — exported top-level component
// ---------------------------------------------------------------------------

export interface DocumentTreeProps {
  /** From useWorkspaces in the loaded state. */
  workspaces: WorkspaceSummary[];
  treeStore: DocTreeStore;
  /** Folder paths + ws ids currently disclosed (top-level and nested). */
  expanded: ReadonlySet<string>;
  selectedDoc: { ws: string; path: string } | null;
  /** Flip a node's disclosure (ws id or folder path). */
  onToggle: (key: string) => void;
  onOpenDoc: (ws: string, path: string) => void;
  /**
   * Epic #406 Phase 3. "Copy link" could not reach the clipboard (no
   * permission, or an insecure origin): the url the user must copy by hand,
   * and the row it belongs to. Null — the normal case — renders nothing.
   *
   * Optional and unrendered today; the tree unit lands the fallback strip.
   */
  copyLinkFallback?: { path: string; url: string } | null;
  /** Retire the fallback strip above (copied, or dismissed). */
  onDismissCopyLinkFallback?: () => void;
}

export function DocumentTree(props: DocumentTreeProps): JSX.Element {
  const { workspaces, treeStore, expanded, selectedDoc, onToggle, onOpenDoc } = props;

  // Roving-tabindex active node — local component state.
  // Initialized to the first workspace's key; clamped on each render so a
  // collapse never strands focus on a now-hidden node.
  const firstWsKey = workspaces.length > 0 ? `ws::${workspaces[0]!.ws}` : "";
  const [activeNodeKey, setActiveNodeKey] = useState<string>(firstWsKey);

  // DOM refs for each visible node — keyed by node key.
  const nodeRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Per-ws tree roots — rebuilt when docs change. Stored in React state so
  // a docs-load triggers a DocumentTree re-render, keeping visibleList (and
  // thus handleKeyDown's closure) current. WorkspaceSubtree also subscribes
  // to useDocs for its own render; the dual subscription is cheap (one store
  // per workspace, both subscriptions share the same listener set).
  const [wsRoots, setWsRoots] = useState<Map<string, TreeNode[]>>(new Map());

  // Build the flat visible list for keyboard navigation.
  // Runs synchronously on every render so it always reflects the latest
  // expanded state and wsRoots (which update when docs load).
  const visibleList = buildVisibleList(workspaces, expanded, wsRoots);

  // Clamp activeNodeKey: if it is not in the visible list (e.g. after a
  // collapse), fall back to the first visible entry.
  const visibleKeys = visibleList.map((e) => e.key);
  const clampedActive =
    visibleKeys.includes(activeNodeKey) ? activeNodeKey : (visibleKeys[0] ?? "");

  // Sync the clamped value back into state only when it diverges (avoids loops).
  useEffect(() => {
    if (clampedActive !== activeNodeKey && clampedActive !== "") {
      setActiveNodeKey(clampedActive);
    }
  }, [clampedActive, activeNodeKey]);

  // Subscribe to each expanded workspace's DocsStore so wsRoots stays
  // current when docs load. When the store transitions to "loaded", we update
  // wsRoots state (triggering a re-render so visibleList and handleKeyDown
  // see the new leaf nodes).
  useEffect(() => {
    const unsubscribes: Array<() => void> = [];
    for (const ws of expanded) {
      // Only workspace ids that are actually in our workspaces list matter.
      const summary = workspaces.find((w) => w.ws === ws);
      if (summary?.availability !== "available") continue;

      const store = treeStore.getWorkspace(ws);
      if (store === undefined) continue;

      const unsub = store.subscribe(() => {
        const st = store.getState();
        if (st.status === "loaded") {
          setWsRoots((prev) => new Map(prev).set(ws, buildDocTree(st.docs)));
        }
      });
      unsubscribes.push(unsub);

      // Build initial roots from the current store state (may already be loaded).
      const st = store.getState();
      if (st.status === "loaded") {
        setWsRoots((prev) => new Map(prev).set(ws, buildDocTree(st.docs)));
      }
    }
    return () => {
      for (const unsub of unsubscribes) unsub();
    };
  }, [expanded, workspaces, treeStore]);

  // ---------------------------------------------------------------------------
  // Keyboard handler (shared across all nodes via onKeyDown prop)
  // ---------------------------------------------------------------------------

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      const currentIndex = visibleList.findIndex((entry) => entry.key === clampedActive);
      const current = visibleList[currentIndex];

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          const next = visibleList[currentIndex + 1];
          if (next) {
            setActiveNodeKey(next.key);
            nodeRefs.current.get(next.key)?.focus();
          }
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          const prev = visibleList[currentIndex - 1];
          if (prev) {
            setActiveNodeKey(prev.key);
            nodeRefs.current.get(prev.key)?.focus();
          }
          break;
        }
        case "ArrowRight": {
          e.preventDefault();
          if (!current) break;
          if (current.kind === "ws") {
            if (current.available !== true) break;
            if (!expanded.has(current.ws)) {
              // Expand: ensure workspace + toggle
              treeStore.ensureWorkspace(current.ws);
              onToggle(current.ws);
            } else {
              // Already expanded: move to first child.
              const nextEntry = visibleList[currentIndex + 1];
              if (nextEntry) {
                setActiveNodeKey(nextEntry.key);
                nodeRefs.current.get(nextEntry.key)?.focus();
              }
            }
          } else if (current.kind === "folder") {
            // Use the composite key (current.key = `${ws}::folder::${path}`) to
            // look up and toggle disclosure — consistent with FolderNode (NFR §66).
            if (!expanded.has(current.key)) {
              onToggle(current.key);
            } else {
              // Already expanded: move to first child.
              const nextEntry = visibleList[currentIndex + 1];
              if (nextEntry) {
                setActiveNodeKey(nextEntry.key);
                nodeRefs.current.get(nextEntry.key)?.focus();
              }
            }
          }
          break;
        }
        case "ArrowLeft": {
          e.preventDefault();
          if (!current) break;
          if (current.kind === "ws") {
            if (expanded.has(current.ws)) {
              onToggle(current.ws);
            }
          } else if (current.kind === "folder") {
            // Use composite key for disclosure lookup (NFR §66).
            if (expanded.has(current.key)) {
              onToggle(current.key);
            } else {
              // Already collapsed: move to parent. Walk backward to the nearest
              // entry at a strictly lower level (WAI-ARIA: ArrowLeft on a collapsed
              // node moves to its parent, not an arbitrary preceding folder).
              // Level of a folder entry: ws=1, depth-1 folder=2, depth-2 folder=3…
              // We derive level from the folderPath segment count + 2 (ws is 1,
              // first-level folder is 2, etc.) but VisibleEntry doesn't store level.
              // Fall back to walking backward to the nearest ws or folder whose key
              // is a prefix-parent of this folder's composite key.
              const currentComposite = current.key; // `${ws}::folder::${path}`
              for (let i = currentIndex - 1; i >= 0; i--) {
                const candidate = visibleList[i];
                if (!candidate) continue;
                if (candidate.kind === "ws" && candidate.ws === current.ws) {
                  // Parent is the workspace row.
                  setActiveNodeKey(candidate.key);
                  nodeRefs.current.get(candidate.key)?.focus();
                  break;
                }
                if (candidate.kind === "folder" && candidate.ws === current.ws) {
                  // A parent folder: its composite key must be a prefix of ours
                  // (e.g. `ws::folder::specs` is the parent of `ws::folder::specs/api`).
                  const candidateComposite = candidate.key;
                  if (currentComposite.startsWith(candidateComposite + "/")) {
                    setActiveNodeKey(candidateComposite);
                    nodeRefs.current.get(candidateComposite)?.focus();
                    break;
                  }
                }
              }
            }
          } else if (current.kind === "leaf") {
            // Move to parent folder or ws. Walk backward to the nearest entry
            // in the same workspace whose key is a prefix-parent of this leaf.
            // The leaf key is `${ws}::leaf::${docPath}`; parent folder keys have
            // the form `${ws}::folder::${folderPath}` where folderPath is a
            // directory prefix of docPath.
            const leafDocPath = current.docPath ?? "";
            for (let i = currentIndex - 1; i >= 0; i--) {
              const candidate = visibleList[i];
              if (!candidate || candidate.ws !== current.ws) continue;
              if (candidate.kind === "ws") {
                setActiveNodeKey(candidate.key);
                nodeRefs.current.get(candidate.key)?.focus();
                break;
              }
              if (candidate.kind === "folder" && candidate.folderPath !== undefined) {
                // Parent folder: folderPath is a directory prefix of the doc path.
                if (leafDocPath.startsWith(candidate.folderPath + "/")) {
                  setActiveNodeKey(candidate.key);
                  nodeRefs.current.get(candidate.key)?.focus();
                  break;
                }
              }
            }
          }
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          if (!current) break;
          if (current.kind === "leaf" && current.docPath) {
            onOpenDoc(current.ws, current.docPath);
          } else if (current.kind === "ws") {
            if (current.available !== true) break;
            if (!expanded.has(current.ws)) {
              treeStore.ensureWorkspace(current.ws);
            }
            onToggle(current.ws);
          } else if (current.kind === "folder") {
            // Use composite key for disclosure toggle (NFR §66).
            onToggle(current.key);
          }
          break;
        }
        default:
          break;
      }
    },
    [visibleList, clampedActive, expanded, onToggle, onOpenDoc, treeStore]
  );

  return (
    <ul
      role="tree"
      aria-label="Workspaces and documents"
      className="list-none p-0 m-0 space-y-0.5"
      onKeyDown={handleKeyDown}
    >
      {workspaces.map((workspace) => {
        const wsKey = `ws::${workspace.ws}`;
        const available = workspace.availability === "available";
        const isExpanded = available && expanded.has(workspace.ws);
        const isFocused = clampedActive === wsKey;
        const store = treeStore.getWorkspace(workspace.ws);

        return (
          <li key={workspace.ws} role="none">
            {/* Workspace row — level 1 treeitem */}
            <div
              role="treeitem"
              aria-level={1}
              aria-expanded={isExpanded}
              aria-disabled={!available}
              tabIndex={isFocused ? 0 : -1}
              ref={(el) => {
                if (el) {
                  nodeRefs.current.set(wsKey, el);
                } else {
                  nodeRefs.current.delete(wsKey);
                }
              }}
              onClick={() => {
                if (!available) return;
                // Expand: ensure (single GET) + toggle disclosure.
                if (!isExpanded) {
                  treeStore.ensureWorkspace(workspace.ws);
                }
                onToggle(workspace.ws);
              }}
              onKeyDown={handleKeyDown}
              className={`flex items-center gap-2 rounded-md px-2 py-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400 ${
                available
                  ? "cursor-pointer hover:bg-zinc-200/50"
                  : "cursor-not-allowed bg-zinc-50 text-zinc-400"
              }`}
            >
              {/* Expand/collapse indicator */}
              <span
                aria-hidden="true"
                className="shrink-0 text-[10px] text-zinc-400 select-none transition-transform"
                style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)" }}
              >
                ▶
              </span>
              {/* Workspace display — folder path rendered for the user (never in telemetry). */}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-zinc-800">
                  {workspaceDisplayName(workspace)}
                </span>
                <span
                  className="block truncate text-[11px] text-zinc-400"
                  title={workspace.path}
                >
                  {available
                    ? workspace.path
                    : workspace.availability === "attaching"
                      ? "Attaching…"
                      : "Unavailable"}
                </span>
              </span>
              {/* Sync-state badge: text label, never color alone (§74). */}
              <SyncStateBadge state={workspace.state} syncEnabled={workspace.syncEnabled} />
            </div>

            {/* Children: render only when expanded (collapsed subtrees not in DOM — §73). */}
            {isExpanded && store !== undefined ? (
              <WorkspaceSubtree
                ws={workspace.ws}
                store={store}
                expanded={expanded}
                selectedDoc={selectedDoc}
                activeNodeKey={clampedActive}
                nodeRefs={nodeRefs}
                onToggle={onToggle}
                onOpenDoc={onOpenDoc}
                onKeyDown={handleKeyDown}
              />
            ) : isExpanded ? (
              // Store not yet in registry (race between expand and ensureWorkspace) —
              // show loading; ensureWorkspace will mount the store imminently.
              <div role="group">
                <DocsLoading />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// WorkspaceFileTree — exported standalone single-workspace file tree
// ---------------------------------------------------------------------------

/** Flat visible entry for WorkspaceFileTree's roving-tabindex model. */
interface WftVisibleEntry {
  key: string;
  kind: "folder" | "leaf";
  /** What the row shows, for jumping to it by typing. */
  label: string;
  folderPath?: string;
  docPath?: string;
}

function buildWftVisibleList(
  ws: string,
  roots: TreeNode[],
  expanded: ReadonlySet<string>,
  labels: FileTreeLabels
): WftVisibleEntry[] {
  const entries: WftVisibleEntry[] = [];
  const flat = visibleNodes(roots, (folderPath) =>
    expanded.has(`${ws}::folder::${folderPath}`)
  );
  for (const { node } of flat) {
    if (node.kind === "folder") {
      entries.push({
        key: `${ws}::folder::${node.path}`,
        kind: "folder",
        label: node.name,
        folderPath: node.path,
      });
    } else {
      entries.push({
        key: `${ws}::leaf::${node.path}`,
        kind: "leaf",
        label: treeLabel(node.doc, node.name, labels),
        docPath: node.path,
      });
    }
  }
  return entries;
}

/** Every folder's disclosure key under `roots`. */
function allFolderKeys(ws: string, roots: readonly TreeNode[]): string[] {
  return roots.flatMap((node) =>
    node.kind === "folder" ? [`${ws}::folder::${node.path}`, ...allFolderKeys(ws, node.children)] : []
  );
}

/** How long a held document rests on a closed folder before it opens. */
const DRAG_OPEN_MS = 600;

export interface WorkspaceFileTreeProps {
  /**
   * Keep only the documents whose title or file name holds every word, with
   * the folders they sit in open. Empty shows everything.
   */
  filter?: string;
  /** Documents to list ahead of the rest of their folder, lowest first. */
  rankOf?: (path: string) => number | undefined;
  ws: string;
  /** Per-ws store; caller obtains via treeStore.ensureWorkspace(ws). */
  store: DocsStore;
  /** Folder disclosure keys `${ws}::folder::${path}`. */
  expanded: ReadonlySet<string>;
  selectedDoc: { ws: string; path: string } | null;
  onToggle: (key: string) => void;
  onOpenDoc: (ws: string, path: string) => void;
  /** "Copy link to folder" — omitted means the affordance isn't rendered. */
  onCopyFolderLink?: (ws: string, folderPath: string) => void;
  /**
   * "New document" affordances inside the tree — the folder-row action and the
   * empty state's CTA. Omitted means this caller may not create documents in
   * this workspace, and both are absent (never disabled).
   */
  onNewDocumentHere?: (ws: string, folderPath: string) => void;
  /**
   * Issue #312: a pending "reveal this folder" request from the doc-bar
   * breadcrumb. The shell has ALREADY seeded the ancestor disclosure keys into
   * `expanded` in the click's own render, so by the time the consume effect
   * below runs the row is normally in the visible list; this prop carries only
   * the half the tree owns — the roving-tabindex key, focus and scroll.
   *
   * Nonce-keyed so pressing the SAME segment twice re-reveals: the {ws, path}
   * pair is unchanged on a repeat press, and a value-compared request would
   * silently drop every reveal after the first.
   */
  revealFolder?: { ws: string; path: string; nonce: number } | null;
  /**
   * Reports that `revealFolder` has been FINISHED WITH — revealed, or given
   * up on. The owner of the request must clear it in response.
   *
   * A component-local "already handled" ref cannot terminate a request the
   * PARENT owns: ShellBody mounts the Files pane conditionally, so collapsing
   * it unmounts this tree and re-expanding mounts a fresh one whose ref is
   * empty again. A still-armed request would then be served a second time,
   * stealing focus with no gesture behind it (issue #312 review).
   */
  onRevealConsumed?: (nonce: number) => void;
  /**
   * Deep link for a document — powers the per-row "Open in a new tab" action
   * (issue #313). Omitted means the affordance isn't rendered at all, the same
   * rule the two folder-row actions above follow.
   */
  docHref?: (ws: string, path: string) => string;
  /**
   * Epic #406 Phase 3: "Copy link" on a document row. Omitted means the menu
   * item isn't rendered at all — the same absent-never-disabled rule the other
   * three row actions follow.
   */
  onCopyDocLink?: (ws: string, path: string) => void;
  /**
   * Issue #1648: "Delete…" on a document row, the menu's last item. Omitted
   * means the row isn't rendered at all (absent, never disabled).
   */
  onDeleteDoc?: (ws: string, path: string) => void;
  /**
   * Issue #1734: "Rename…" on a document row, above "Delete…"'s separator.
   * Omitted means the row isn't rendered at all (absent, never disabled).
   */
  onRenameDoc?: (ws: string, path: string) => void;
  /**
   * Epic #406 Phase 3. A copy could not reach the clipboard (no permission, or
   * an insecure origin): the url to copy by hand and the row it belongs to.
   * The strip renders UNDER THAT ROW, never at the bottom of the pane.
   */
  copyLinkFallback?: { path: string; url: string } | null;
  /** Retire the fallback strip (copied, or dismissed). */
  onDismissCopyLinkFallback?: () => void;
}

/**
 * Issue #312: how many pages a single pending reveal may drive before it gives
 * up. The daemon pages at ~100 docs, so 20 pages is ~2000 documents: an
 * explicit gesture earns some paging, but never an unbounded sequential crawl
 * of a very large workspace. Counted PER REQUEST (see revealPagesRef) so one
 * reveal's spend can never starve a later one.
 */
const REVEAL_PAGE_BUDGET = 20;

export function WorkspaceFileTree(props: WorkspaceFileTreeProps): JSX.Element {
  const {
    ws,
    store,
    expanded: openFolders,
    selectedDoc,
    onToggle: onToggleFolder,
    onOpenDoc,
    onCopyFolderLink,
    onNewDocumentHere,
    revealFolder,
    onRevealConsumed,
    docHref,
    onCopyDocLink,
    onDeleteDoc,
    onRenameDoc,
    copyLinkFallback,
    onDismissCopyLinkFallback,
    filter = "",
    rankOf,
  } = props;
  const docsState = useDocs(store);
  const extras = useContext(TreeRowExtrasContext);
  const filtering = filter.trim() !== "";

  // Safety-net: open if idle (caller normally pre-initializes via ensureWorkspace).
  useEffect(() => {
    if (docsState.status === "idle") {
      void store.open(ws);
    }
  }, [docsState.status, store, ws]);

  // Compute roots only when loaded; empty array otherwise.
  const roots: TreeNode[] =
    docsState.status === "loaded"
      ? buildDocTree(filtering ? filterDocs(docsState.docs, filter) : docsState.docs, {
          labelOf: (doc) => treeLabel(doc, fileNameOfPath(doc.path), extras.labels),
          ...(rankOf !== undefined ? { rankOf: (doc) => rankOf(doc.path) } : {}),
        })
      : [];

  // A filter opens every folder it keeps. Folding one then is part of looking
  // through the results, so it is forgotten with the filter and never touches
  // the folders the person left open.
  const [foldedInFilter, setFoldedInFilter] = useState<{ filter: string; keys: ReadonlySet<string> }>({
    filter: "",
    keys: new Set(),
  });
  const folded = foldedInFilter.filter === filter ? foldedInFilter.keys : new Set<string>();
  const expanded: ReadonlySet<string> = filtering
    ? new Set(allFolderKeys(ws, roots).filter((key) => !folded.has(key)))
    : openFolders;
  const onToggle = filtering
    ? (key: string): void => {
        const keys = new Set(folded);
        if (!keys.delete(key)) keys.add(key);
        setFoldedInFilter({ filter, keys });
      }
    : onToggleFolder;

  // Flat visible list for keyboard navigation — recomputed each render.
  const visibleList = buildWftVisibleList(ws, roots, expanded, extras.labels);

  // Roving-tabindex active node — local component state.
  const [activeNodeKey, setActiveNodeKey] = useState<string>("");
  const nodeRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Clamp activeNodeKey when the visible list changes (e.g. after docs load or collapse).
  const visibleKeys = visibleList.map((e) => e.key);
  const clampedActive =
    visibleKeys.includes(activeNodeKey) ? activeNodeKey : (visibleKeys[0] ?? "");

  useEffect(() => {
    if (clampedActive !== activeNodeKey && clampedActive !== "") {
      setActiveNodeKey(clampedActive);
    }
  }, [clampedActive, activeNodeKey]);

  // The open document's row: brought into view and made the tab stop ONCE per
  // document, when its row first exists (the list may still be loading). Never
  // focused, and never again, so scrolling away from it sticks.
  const shownDocRef = useRef<string | null>(null);
  const selectedKey =
    selectedDoc !== null && selectedDoc.ws === ws ? `${ws}::leaf::${selectedDoc.path}` : null;
  const selectedVisible = selectedKey !== null && visibleKeys.includes(selectedKey);
  useEffect(() => {
    if (selectedKey === null) shownDocRef.current = null;
    if (selectedKey === null || !selectedVisible || shownDocRef.current === selectedKey) return;
    shownDocRef.current = selectedKey;
    setActiveNodeKey(selectedKey);
    const el = nodeRefs.current.get(selectedKey);
    // jsdom implements no scrollIntoView.
    if (typeof el?.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }, [selectedKey, selectedVisible]);

  // Dragging a document into a folder.
  const heldRef = useRef<string | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const clearOpenTimer = (): void => {
    if (openTimerRef.current !== null) clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
  };
  useEffect(() => clearOpenTimer, []);
  const endDrag = (): void => {
    heldRef.current = null;
    clearOpenTimer();
    setDragOver(null);
  };
  const drag: TreeDrag = {
    over: dragOver,
    start: (e, path) => {
      heldRef.current = path;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", path);
    },
    end: endDrag,
    into: (folder) => ({
      onDragOver: (e) => {
        const held = heldRef.current;
        // Something from outside the tree is not ours to take.
        if (held === null) return;
        e.stopPropagation();
        const moves = parentFolder(held) !== folder;
        if (moves) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }
        const over = moves ? folder : null;
        if (over === dragOver) return;
        clearOpenTimer();
        setDragOver(over);
        const key = `${ws}::folder::${folder}`;
        if (over !== null && over !== "" && !expanded.has(key)) {
          openTimerRef.current = setTimeout(() => onToggle(key), DRAG_OPEN_MS);
        }
      },
      onDrop: (e) => {
        const held = heldRef.current;
        if (held === null) return;
        e.preventDefault();
        e.stopPropagation();
        endDrag();
        if (parentFolder(held) !== folder) extras.onMoveDoc?.(ws, held, folder);
      },
    }),
  };

  // ---------------------------------------------------------------------------
  // Issue #312: consume a pending folder reveal
  // ---------------------------------------------------------------------------
  //
  // DECLARED AFTER THE CLAMP EFFECT ON PURPOSE. Both fire in the same commit on
  // the render where the revealed row first becomes visible, and both close
  // over that render's `activeNodeKey`; were this first, the clamp would land
  // its `visibleKeys[0]` fallback second and clobber the reveal. Last setter in
  // declaration order wins.
  //
  // Moving focus WITHOUT setting the active key would be wrong on its own too:
  // the row would stay `tabIndex={-1}`, the next arrow key would jump to
  // whatever `visibleKeys[0]` is, and the clamp would eat the reveal on the
  // very next render.

  /** The last nonce this tree finished with — revealed, or given up on. */
  const consumedRevealNonceRef = useRef<number | null>(null);
  /** Pages driven for the CURRENT request only; reset whenever the nonce moves. */
  const revealPagesRef = useRef<{ nonce: number; pages: number }>({ nonce: -1, pages: 0 });

  useEffect(() => {
    if (revealFolder == null) return;
    // One exit for every terminal outcome. The local ref stops this tree from
    // serving the same nonce twice before the parent's clear lands; the
    // callback is what actually disarms the request, so a later remount has
    // nothing left to re-serve.
    const finish = (nonce: number): void => {
      consumedRevealNonceRef.current = nonce;
      onRevealConsumed?.(nonce);
    };
    // A request naming another workspace is not ours to serve — this tree is
    // simply the outgoing one while the shell switches.
    if (revealFolder.ws !== ws) return;
    if (consumedRevealNonceRef.current === revealFolder.nonce) return;

    const key = `${ws}::folder::${revealFolder.path}`;
    if (visibleKeys.includes(key)) {
      const el = nodeRefs.current.get(key);
      // The row is in the list but its ref has not been registered yet: wait a
      // render rather than falling through to the give-up table, which would
      // consume the nonce for a folder that is actually right there.
      if (el === undefined) return;
      finish(revealFolder.nonce);
      setActiveNodeKey(key);
      el.focus();
      // jsdom implements no scrollIntoView and this repo carries no global
      // polyfill, so the call is guarded rather than assumed.
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
      return;
    }

    // Absent. Folder nodes are DERIVED from the paginated doc list, so "not
    // here yet" and "not here at all" look identical until the list is
    // exhausted. Wait while pages can still arrive; give up SILENTLY when they
    // cannot — the ?dir= boot precedent verbatim: telling empty from absent
    // would mean reporting not-found on every slow load. A real paging failure
    // is already surfaced by the tree's own retry banner; the reveal does not
    // duplicate it.
    if (docsState.status !== "loaded") return; // page 1 still in flight
    // Stale-while-revalidate: a warm cache renders the PREVIOUS drain's list
    // immediately with `revalidating: true` while the fresh one is in flight.
    // docs-store's contract is explicit that a caller needing a COMPLETE list
    // must treat that as still-loading — without this, a folder absent from the
    // cached list is read as "exhausted, not there" and the press no-ops.
    if (docsState.revalidating === true) return;
    if (docsState.loadMoreFailure !== undefined) {
      finish(revealFolder.nonce);
      return;
    }
    if (docsState.nextCursor === null) {
      // The list is exhausted and the folder is not in it.
      finish(revealFolder.nonce);
      return;
    }
    if (docsState.loadingMore) return; // a page is already on the wire

    if (revealPagesRef.current.nonce !== revealFolder.nonce) {
      revealPagesRef.current = { nonce: revealFolder.nonce, pages: 0 };
    }
    if (revealPagesRef.current.pages >= REVEAL_PAGE_BUDGET) {
      finish(revealFolder.nonce);
      return;
    }
    revealPagesRef.current.pages += 1;
    void store.loadMore();
    // `visibleKeys` is a fresh array every render, so the deps name what it is
    // DERIVED from (ws + docs + disclosure) instead of its identity.
  }, [revealFolder, ws, docsState, expanded, store, onRevealConsumed]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      const currentIndex = visibleList.findIndex((entry) => entry.key === clampedActive);
      const current = visibleList[currentIndex];

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          const next = visibleList[currentIndex + 1];
          if (next) {
            setActiveNodeKey(next.key);
            nodeRefs.current.get(next.key)?.focus();
          }
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          const prev = visibleList[currentIndex - 1];
          if (prev) {
            setActiveNodeKey(prev.key);
            nodeRefs.current.get(prev.key)?.focus();
          }
          break;
        }
        case "ArrowRight": {
          e.preventDefault();
          if (!current) break;
          if (current.kind === "folder") {
            if (!expanded.has(current.key)) {
              onToggle(current.key);
            } else {
              // Already expanded: move to first child.
              const nextEntry = visibleList[currentIndex + 1];
              if (nextEntry) {
                setActiveNodeKey(nextEntry.key);
                nodeRefs.current.get(nextEntry.key)?.focus();
              }
            }
          }
          break;
        }
        case "ArrowLeft": {
          e.preventDefault();
          if (!current) break;
          if (current.kind === "folder") {
            if (expanded.has(current.key)) {
              onToggle(current.key);
            } else {
              // Already collapsed: walk backward to the nearest ancestor folder.
              const currentComposite = current.key;
              for (let i = currentIndex - 1; i >= 0; i--) {
                const candidate = visibleList[i];
                if (!candidate) continue;
                if (
                  candidate.kind === "folder" &&
                  currentComposite.startsWith(candidate.key + "/")
                ) {
                  setActiveNodeKey(candidate.key);
                  nodeRefs.current.get(candidate.key)?.focus();
                  break;
                }
              }
            }
          } else if (current.kind === "leaf") {
            // Walk backward to the nearest ancestor folder.
            const leafDocPath = current.docPath ?? "";
            for (let i = currentIndex - 1; i >= 0; i--) {
              const candidate = visibleList[i];
              if (!candidate) continue;
              if (
                candidate.kind === "folder" &&
                candidate.folderPath !== undefined &&
                leafDocPath.startsWith(candidate.folderPath + "/")
              ) {
                setActiveNodeKey(candidate.key);
                nodeRefs.current.get(candidate.key)?.focus();
                break;
              }
            }
          }
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          if (!current) break;
          if (current.kind === "leaf" && current.docPath) {
            onOpenDoc(ws, current.docPath);
          } else if (current.kind === "folder") {
            onToggle(current.key);
          }
          break;
        }
        default: {
          // Typing a letter goes to the next row that starts with it.
          if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) break;
          const letter = e.key.toLowerCase();
          const rest = [...visibleList.slice(currentIndex + 1), ...visibleList.slice(0, currentIndex + 1)];
          const next = rest.find((entry) => entry.label.toLowerCase().startsWith(letter));
          if (next === undefined) break;
          e.preventDefault();
          setActiveNodeKey(next.key);
          nodeRefs.current.get(next.key)?.focus();
          break;
        }
      }
    },
    [visibleList, clampedActive, expanded, onToggle, onOpenDoc, ws]
  );

  let content: ReactNode;
  switch (docsState.status) {
    case "idle":
    case "loading":
      content = (
        <li role="none">
          <DocsLoading />
        </li>
      );
      break;
    case "failed":
      content = (
        <li role="none">
          <ListErrorView
            failure={docsState.failure}
            onRetry={() => void store.retry()}
          />
        </li>
      );
      break;
    case "loaded": {
      if (docsState.docs.length === 0 && docsState.nextCursor === null) {
        content = (
          <li role="none">
            {/* The empty state's CTA targets the workspace root — there is no
                folder to prefill when the workspace has nothing in it. */}
            <NoDocumentsEmptyState
              {...(onNewDocumentHere !== undefined
                ? { onNewDocument: () => onNewDocumentHere(ws, "") }
                : {})}
            />
          </li>
        );
        break;
      }
      content = (
        <>
          {roots.map((node) =>
            node.kind === "folder" ? (
              <FolderNode
                key={node.path}
                node={node}
                level={1}
                ws={ws}
                expanded={expanded}
                selectedDoc={selectedDoc}
                activeNodeKey={clampedActive}
                nodeRefs={nodeRefs}
                onToggle={onToggle}
                onOpenDoc={onOpenDoc}
                onKeyDown={handleKeyDown}
                onCopyFolderLink={onCopyFolderLink}
                onNewDocumentHere={onNewDocumentHere}
                docHref={docHref}
                onCopyDocLink={onCopyDocLink}
                onDeleteDoc={onDeleteDoc}
                onRenameDoc={onRenameDoc}
                onActivateRow={setActiveNodeKey}
                copyLinkFallback={copyLinkFallback}
                onDismissCopyLinkFallback={onDismissCopyLinkFallback}
              />
            ) : (
              <LeafRow
                key={node.path}
                node={node}
                ws={ws}
                level={1}
                isSelected={selectedDoc?.ws === ws && selectedDoc.path === node.path}
                isFocused={clampedActive === `${ws}::leaf::${node.path}`}
                nodeRef={(el) => {
                  const key = `${ws}::leaf::${node.path}`;
                  if (el) {
                    nodeRefs.current.set(key, el);
                  } else {
                    nodeRefs.current.delete(key);
                  }
                }}
                onOpen={onOpenDoc}
                onKeyDown={handleKeyDown}
                docHref={docHref}
                onCopyDocLink={onCopyDocLink}
                onDeleteDoc={onDeleteDoc}
                onRenameDoc={onRenameDoc}
                onActivateRow={setActiveNodeKey}
                copyLinkFallback={copyLinkFallback}
                onDismissCopyLinkFallback={onDismissCopyLinkFallback}
              />
            )
          )}
          {/* Mid-load failure banner — keep partial tree, surface retry. */}
          {docsState.loadMoreFailure !== undefined ? (
            <li role="none">
              <ListErrorView
                failure={docsState.loadMoreFailure}
                onRetry={() => void store.retry()}
              />
            </li>
          ) : null}
          {/* Passive progress line — the store drains the remaining pages on
              its own; never silently truncate. */}
          {docsState.nextCursor !== null && docsState.loadMoreFailure === undefined ? (
            <li role="none">
              <div className="px-3 py-2 text-center">
                <p role="status" className="text-xs text-zinc-500">
                  Loading the rest of the documents…
                </p>
              </div>
            </li>
          ) : null}
        </>
      );
      break;
    }
  }

  return (
    <TreeDragContext.Provider value={extras.onMoveDoc === undefined ? null : drag}>
    <ul
      role="tree"
      aria-label="Files"
      data-dm-drop-target={dragOver === "" ? "" : undefined}
      className="m-0 min-h-full list-none rounded-md p-0 data-[dm-drop-target]:bg-accent-100"
      // Rows handle their own keys. Handling the bubbled event here as well ran
      // every key twice (Enter opened a folder and shut it again) and took Enter
      // away from the "⋯" menu's items.
      onKeyDown={(e) => {
        if (e.target === e.currentTarget) handleKeyDown(e);
      }}
      // However a row got focus, a click included, the arrow keys go on from it.
      onFocus={(e) => {
        for (const [key, el] of nodeRefs.current) {
          if (el === e.target) setActiveNodeKey(key);
        }
      }}
      {...(extras.onMoveDoc === undefined ? {} : drag.into(""))}
    >
      {content}
    </ul>
    </TreeDragContext.Provider>
  );
}
