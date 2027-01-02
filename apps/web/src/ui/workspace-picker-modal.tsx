// WorkspacePickerModal — the workspace SWITCHER (epic #406, Phase 2).
//
// Phase 1 left this a modal that did two jobs at once: pick a workspace, and
// administer the list of them. Phase 2 keeps only the first. What you see now
// is a 360px popover anchored under the workspace button (at the top of the Files
// pane, or in the header while that pane is folded), holding a
// search field, a "Recent" group, and every workspace by name with when you
// last opened it. It shows no kind word and no kind filter chips; a
// workspace's kind shows in its landing page header — the switcher only switches.
//
// A popover, not a scrimmed modal: changing workspace is a navigation, not a
// decision, and dimming the whole document to make it overstates the act.
// Escape and an outside click both dismiss; focus lands in the search field
// and is restored to the opener on the way out; Tab still cycles within.
//
// Contents, top to bottom:
// - The search field (the head — there is no title bar and no close button).
// - WorkspaceList: ONE `role="listbox" aria-label="Workspaces"` with three
//   groups (Recent · All workspaces · N · Limited access). That listbox name
//   is a contract — `shell-test-utils.ts`'s openWorkspacePicker() resolves it
//   and 61 test files go through that helper.
// - A "New workspace" button (when `onNewWorkspace` is given), pinned below the
//   list, with "Import workspace (.zip)" under it. Both open the guided dialog
//   in new-workspace-dialog.tsx.
//
// Copy rules match the rest of the workspace surfaces: daemon envelope
// messages render VERBATIM, never masked or re-derived.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from "react";
import { ImportIcon, PlusIcon } from "./icons";
import type { WorkspacesStore } from "../workspaces/workspaces-store";
import { useWorkspaces } from "../workspaces/use-workspaces";
import { workspaceDisplayName } from "../workspaces/workspace-label";
import { readRecentWorkspaces } from "../workspaces/recent-workspaces";
import { IMPORT_WORKSPACE_LABEL } from "../workspaces/workspace-import";
import { WorkspaceList } from "./workspace-list";
import { ListErrorView } from "./workspace-screens";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

export interface WorkspacePickerModalProps {
  workspacesStore: WorkspacesStore;
  selectedWs: string | null;
  onSelectWs: (ws: string) => void;
  /**
   * Leave the switcher for the guided "New workspace" dialog (the shell swaps
   * one for the other). Omitted while the caller's identity is unresolved or
   * signed out: no button.
   */
  onNewWorkspace?: () => void;
  /** The same dialog, started from an exported workspace's zip. Offered beside New workspace. */
  onImportWorkspace?: () => void;
  onClose: () => void;
  /**
   * #406 Phase 2: how many things in the CURRENTLY OPEN workspace are waiting
   * on this viewer — the inbox sweep's count, which the shell owns. Rides the
   * current row as a "N waiting" chip and nothing else: the sweep is one
   * workspace at a time, so a count for a row you are not in does not exist.
   * Omitted (or 0) renders no chip.
   */
  waitingCount?: number;
  /** The button that opened it: the popover hangs under it. */
  anchorRef?: { readonly current: HTMLElement | null };
  /** Changes when that button moves, so the popover follows it. */
  anchorPlace?: string;
}

export function WorkspacePickerModal(props: WorkspacePickerModalProps): JSX.Element {
  const { workspacesStore, onSelectWs, onClose, anchorRef, anchorPlace } = props;
  const workspacesState = useWorkspaces(workspacesStore);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const [query, setQuery] = useState("");

  /**
   * The browser's recently-opened records. Read ONCE per mount: the switcher
   * is short-lived, and re-reading storage on every keystroke of the search
   * field would buy nothing. `readRecentWorkspaces` never throws.
   */
  const [recent] = useState(() => readRecentWorkspaces());
  const [now] = useState(() => Date.now());

  // Before paint, so it never shows anywhere but under its button.
  useLayoutEffect(() => {
    const popover = dialogRef.current;
    const anchor = anchorRef?.current?.getBoundingClientRect();
    if (popover === null || anchor === undefined) return;
    const left = Math.min(anchor.left, window.innerWidth - popover.offsetWidth - 8);
    popover.style.left = `${Math.max(8, left)}px`;
    popover.style.top = `${anchor.bottom + 4}px`;
    popover.style.maxHeight = `calc(100vh - ${anchor.bottom + 16}px)`;
  }, [anchorRef, anchorPlace]);

  // Remember the opener for the lifetime of this mounted modal.
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  // Opens focused on the search field.
  useEffect(() => {
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  // Escape belongs to the open popover, even when the browser has parked
  // focus on <body> after a click on non-interactive copy (issue #684). A
  // document listener also covers that focusless state; nested dialogs can
  // still keep Escape for themselves by stopping the bubbling key event.
  useEffect(() => {
    function handleDocumentKeyDown(e: globalThis.KeyboardEvent): void {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown);
  }, [onClose]);

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusable = getFocusable(dialog);
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey) {
          if (document.activeElement === first || document.activeElement === dialog) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    },
    []
  );

  function handleDialogMouseDown(e: MouseEvent<HTMLDivElement>): void {
    const target = e.target;
    if (!(target instanceof Element)) return;
    // Keep the browser's normal focus behavior for controls and their labels.
    if (target.closest(`${FOCUSABLE_SELECTORS}, label`) !== null) return;
    // A press on a heading or hint should leave focus inside the aria-modal
    // popover rather than dropping it to <body>.
    e.preventDefault();
    dialogRef.current?.focus();
  }

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) {
      onClose();
    }
  }

  /** Row selection: select the workspace, then close — picking is why we're here. */
  function handleSelectWs(ws: string): void {
    onSelectWs(ws);
    onClose();
  }

  /** Down goes into the list; Enter opens the first match of what was typed. */
  function handleSearchKeyDown(e: ReactKeyboardEvent<HTMLInputElement>): void {
    const list = dialogRef.current?.querySelector('[role="listbox"]');
    if (e.key === "ArrowDown") {
      const row = list?.querySelector<HTMLElement>('button[tabindex="0"]');
      if (row == null) return;
      e.preventDefault();
      row.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      list?.querySelector<HTMLElement>("[data-dm-enter-opens]")?.click();
    }
  }

  /**
   * The search field filters by NAME substring, case-insensitively — the one
   * thing a person types into a switcher. It filters the rows, not the
   * grouping: a recent workspace that matches stays in "Recent".
   */
  const needle = query.trim().toLowerCase();
  const visibleWorkspaces =
    workspacesState.status === "loaded"
      ? needle === ""
        ? workspacesState.workspaces
        : workspacesState.workspaces.filter((w) =>
            workspaceDisplayName(w).toLowerCase().includes(needle)
          )
      : [];

  let listContent: JSX.Element;
  if (workspacesState.status === "loading") {
    listContent = (
      <div role="status" aria-live="polite" aria-busy="true" className="px-3.5 py-4">
        <p className="text-sm text-zinc-500">Loading workspaces…</p>
      </div>
    );
  } else if (workspacesState.status === "failed") {
    listContent = (
      <div className="px-2.5 py-2">
        <ListErrorView
          failure={workspacesState.failure}
          onRetry={() => void workspacesStore.load()}
        />
      </div>
    );
  } else if (workspacesState.workspaces.length === 0) {
    listContent = (
      <p role="status" className="px-3.5 py-4 text-sm text-zinc-500">
        No workspaces in your list yet.
      </p>
    );
  } else if (visibleWorkspaces.length === 0) {
    listContent = (
      <p role="status" className="px-3.5 py-4 text-sm text-zinc-500">
        No workspaces match that search.
      </p>
    );
  } else {
    listContent = (
      <WorkspaceList
        workspaces={visibleWorkspaces}
        selectedWs={props.selectedWs}
        onSelectWs={handleSelectWs}
        recent={recent}
        now={now}
        // "All workspaces · N" names the REGISTRY, not the search result —
        // `visibleWorkspaces` above is already filtered by the search field,
        // and a heading that counted it would drop to "· 1" beside a single
        // match and quietly agree that one is all there is.
        totalCount={workspacesState.workspaces.length}
        markFirst={needle !== ""}
        onLeaveTop={() => searchRef.current?.focus()}
        {...(props.waitingCount !== undefined ? { waitingCount: props.waitingCount } : {})}
      />
    );
  }

  return (
    /* Backdrop. Transparent rather than a scrim: the switcher is a popover
       anchored under the header's workspace button, not a modal over the app,
       and dimming the whole document to change workspace overstates the act.
       It still catches the outside click that closes it. */
    <div role="presentation" className="fixed inset-0 z-50" onClick={handleBackdropClick}>
      {/* The popover. Its place comes from the button that opened it (above);
          the classes are where it sits with no button to hang from. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Switch workspace"
        tabIndex={-1}
        data-dm-workspace-switcher
        className="absolute left-2 top-[62px] flex max-h-[calc(100vh-80px)] w-[360px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl"
        onKeyDown={handleKeyDown}
        onMouseDown={handleDialogMouseDown}
        // Prevent the backdrop click from firing when clicking inside.
        onClick={(e) => e.stopPropagation()}
      >
        {/* Board `.palin` at 42px: the search field IS the head — there is no
            title bar and no close button, because Escape and an outside click
            are how a popover goes away. */}
        <div className="flex h-[42px] shrink-0 items-center gap-2.5 border-b border-zinc-200 px-3.5">
          <svg
            aria-hidden="true"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            className="shrink-0 text-zinc-400"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            ref={searchRef}
            type="text"
            value={query}
            aria-label="Find a workspace"
            placeholder="Find a workspace…"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            className="dm-bare-input min-w-0 flex-1 bg-transparent text-[13px] text-zinc-900 placeholder:text-zinc-500 focus:outline-none"
          />
        </div>

        <div className="dm-scroll min-h-0 flex-1 overflow-y-auto pb-1.5">
          {listContent}
        </div>

        {/* Outside the scroller, so a long list never hides it. */}
        {props.onNewWorkspace !== undefined ? (
          <div className="shrink-0 border-t border-zinc-200 p-1.5">
            <button
              type="button"
              onClick={props.onNewWorkspace}
              className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] font-medium text-zinc-800 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <PlusIcon className="h-4 w-4 shrink-0 text-zinc-500" />
              New workspace
            </button>
            {props.onImportWorkspace !== undefined ? (
              <button
                type="button"
                onClick={props.onImportWorkspace}
                className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] font-medium text-zinc-800 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                <ImportIcon className="h-4 w-4 shrink-0 text-zinc-500" />
                {IMPORT_WORKSPACE_LABEL}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
