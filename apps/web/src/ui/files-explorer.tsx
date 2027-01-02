// FilesExplorer: what fills the Files pane for one workspace. Top to bottom:
// the filter, the pinned documents, then the Files heading with its controls
// and the tree itself (`WorkspaceFileTree`, document-tree.tsx).
//
// It owns what is a matter of LOOKING at the files: the typed filter, how rows
// are named and ordered, and the pins. Which folders are open, which document is
// open and every change to a document stay the shell's.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { filterDocs, fileNameOfPath } from "../workspaces/doc-tree";
import {
  readFileTreeView,
  readPinnedDocs,
  writeFileTreeView,
  writePinnedDocs,
  type FileTreeView,
} from "../workspaces/file-tree-prefs";
import { readRecentDocs } from "../workspaces/recent-docs";
import { useDocs } from "../workspaces/use-docs";
import {
  TreeRowExtrasContext,
  WorkspaceFileTree,
  treeLabel,
  type TreeRowExtras,
  type WorkspaceFileTreeProps,
} from "./document-tree";
import { PlusIcon } from "./icons";
import { queryWords } from "./highlighted-text";

export interface FilesExplorerProps
  extends Omit<WorkspaceFileTreeProps, "filter" | "rankOf">,
    Pick<TreeRowExtras, "onMoveDoc" | "onRequestMove" | "waiting"> {
  /** Fold every folder of this workspace. */
  onCollapseAll: () => void;
  /** Open search with what was typed here. */
  onSearchText: (query: string) => void;
  /** "New document", beside the open one. Omitted: the caller may not create. */
  onNewDocument?: () => void;
  /** Omitted: this caller has no deleted-files list. */
  onOpenDeletedFiles?: () => void;
  scrollRef: Ref<HTMLDivElement>;
  /** Rendered under the tree (the copy-link status). */
  children?: ReactNode;
}

const HEAD_BUTTON =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

function HeadIcon(props: { children: ReactNode }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {props.children}
    </svg>
  );
}

/** "View options": how rows are named, and how they are ordered. */
function ViewMenu(props: { view: FileTreeView; onChange: (view: FileTreeView) => void }): JSX.Element {
  const { view, onChange } = props;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus();
    const onDown = (e: Event): void => {
      if (e.target instanceof Node && rootRef.current?.contains(e.target) !== true) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key === "Tab") {
      setOpen(false);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? -1 : null;
    if (to === null) return;
    e.preventDefault();
    items.at(to % items.length)?.focus();
  }

  const item = (label: string, checked: boolean, next: Partial<FileTreeView>): JSX.Element => (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={-1}
      onClick={() => {
        onChange({ ...view, ...next });
        setOpen(false);
        buttonRef.current?.focus();
      }}
      className="flex h-8 w-full items-center justify-between gap-3 rounded-md px-2 text-left text-[13px] text-zinc-800 hover:bg-zinc-100 focus:bg-zinc-100 focus:outline-none"
    >
      {label}
      {checked ? (
        <span className="text-accent-700">
          <HeadIcon>
            <path d="m3 8.5 3.2 3.2L13 5" />
          </HeadIcon>
        </span>
      ) : null}
    </button>
  );

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="View options"
        title="View options"
        onClick={() => setOpen((prev) => !prev)}
        className={HEAD_BUTTON}
      >
        <HeadIcon>
          <path d="M2.5 5h5M11.5 5h2M2.5 11h2M8.5 11h5" />
          <circle cx="9.5" cy="5" r="1.8" />
          <circle cx="6.5" cy="11" r="1.8" />
        </HeadIcon>
      </button>
      {open ? (
        <div
          role="menu"
          aria-label="View options"
          onKeyDown={onKeyDown}
          className="absolute right-0 top-full z-20 mt-1 w-[210px] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-lg"
        >
          <div role="group" aria-label="Show">
            <div aria-hidden="true" className="dm-section-label px-2 pb-1 pt-1">Show</div>
            {item("Document titles", view.labels === "titles", { labels: "titles" })}
            {item("File names", view.labels === "names", { labels: "names" })}
          </div>
          <div role="separator" className="my-1 h-px bg-zinc-200" />
          <div role="group" aria-label="Order">
            <div aria-hidden="true" className="dm-section-label px-2 pb-1 pt-1">Order</div>
            {item("A to Z", view.sort === "name", { sort: "name" })}
            {item("Recently opened first", view.sort === "recent", { sort: "recent" })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function FilesExplorer(props: FilesExplorerProps): JSX.Element {
  const {
    onMoveDoc,
    onRequestMove,
    waiting,
    onCollapseAll,
    onSearchText,
    onNewDocument,
    onOpenDeletedFiles,
    scrollRef,
    children,
    ...tree
  } = props;
  const { ws, store, selectedDoc, onOpenDoc, revealFolder } = tree;
  const docsState = useDocs(store);
  const docs = docsState.status === "loaded" ? docsState.docs : undefined;
  const pinnedHeadingId = useId();

  const [view, setView] = useState(readFileTreeView);
  function changeView(next: FileTreeView): void {
    setView(next);
    writeFileTreeView(next);
  }

  // -------------------------------------------------------------------------
  // The filter. Opening a document or revealing a folder ends it: both are
  // "show me where this is", which a narrowed tree can't answer.
  // -------------------------------------------------------------------------
  const [filter, setFilter] = useState("");
  const filtering = filter.trim() !== "";
  const openPath = selectedDoc?.path ?? null;
  const revealNonce = revealFolder?.nonce ?? null;
  useEffect(() => setFilter(""), [ws, openPath, revealNonce]);
  const matches = useMemo(() => (filtering && docs !== undefined ? filterDocs(docs, filter) : []), [
    docs,
    filter,
    filtering,
  ]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const treeBoxRef = useRef<HTMLDivElement | null>(null);

  function onFilterKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === "Escape" && filter !== "") {
      e.preventDefault();
      e.stopPropagation();
      setFilter("");
      return;
    }
    const rows = treeBoxRef.current;
    if (e.key === "ArrowDown") {
      const first = rows?.querySelector<HTMLElement>('[role="treeitem"]');
      if (first == null) return;
      e.preventDefault();
      first.focus();
      return;
    }
    if (e.key === "Enter" && filtering) {
      e.preventDefault();
      // The first document as drawn: documents are the rows with a selection.
      rows?.querySelector<HTMLElement>('[role="treeitem"][aria-selected]')?.click();
    }
  }

  // -------------------------------------------------------------------------
  // Pins. Read again with every new list: a rename moves the stored pin and
  // then refreshes the list. A pin whose document is not listed is not drawn.
  // -------------------------------------------------------------------------
  const [pinEdits, setPinEdits] = useState(0);
  const pins = useMemo(() => readPinnedDocs(ws), [ws, docs, pinEdits]);
  const togglePin = useCallback(
    (path: string): void => {
      const now = readPinnedDocs(ws);
      writePinnedDocs(ws, now.includes(path) ? now.filter((p) => p !== path) : [...now, path]);
      setPinEdits((n) => n + 1);
    },
    [ws]
  );
  const byPath = useMemo(() => new Map((docs ?? []).map((doc) => [doc.path, doc] as const)), [docs]);
  const pinnedDocs = pins.flatMap((path) => byPath.get(path) ?? []);

  // Read when the order is chosen, not on every open, so rows don't jump from
  // under the pointer that just opened one.
  const ranks = useMemo(
    () => new Map(view.sort === "recent" ? readRecentDocs(ws).map((doc, i) => [doc.path, i] as const) : []),
    [view.sort, ws]
  );

  const extras = useMemo<TreeRowExtras>(
    () => ({
      labels: view.labels,
      filterWords: queryWords(filter),
      pinned: new Set(pins),
      onTogglePin: togglePin,
      waiting,
      ...(onMoveDoc !== undefined ? { onMoveDoc } : {}),
      ...(onRequestMove !== undefined ? { onRequestMove } : {}),
    }),
    [view.labels, filter, pins, togglePin, waiting, onMoveDoc, onRequestMove]
  );

  return (
    <>
      <div className="shrink-0 px-2.5 pt-1.5">
        <div className="flex h-[34px] items-center gap-2 rounded-lg border border-zinc-300 bg-white px-2.5 focus-within:border-accent focus-within:ring-1 focus-within:ring-accent">
          <span className="text-zinc-400">
            <HeadIcon>
              <path d="M2.5 4h11M4.5 8h7M6.5 12h3" />
            </HeadIcon>
          </span>
          <input
            ref={inputRef}
            type="text"
            value={filter}
            aria-label="Filter files"
            placeholder="Filter files"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={onFilterKeyDown}
            className="dm-bare-input min-w-0 flex-1 bg-transparent text-[13px] text-zinc-900 placeholder:text-zinc-500 focus:outline-none"
          />
          <span role="status" className="text-[12px] tabular-nums text-zinc-500">
            {filtering && docs !== undefined ? (
              <>
                {matches.length}
                <span className="sr-only">{matches.length === 1 ? " document" : " documents"}</span>
              </>
            ) : null}
          </span>
          {filter !== "" ? (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => {
                setFilter("");
                inputRef.current?.focus();
              }}
              className="-mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <HeadIcon>
                <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
              </HeadIcon>
            </button>
          ) : null}
        </div>
      </div>

      <div ref={scrollRef} className="dm-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 pb-2">
        {pinnedDocs.length > 0 && !filtering ? (
          <section aria-labelledby={pinnedHeadingId} className="pt-3">
            <h2 id={pinnedHeadingId} className="dm-section-label px-1.5 pb-1">
              Pinned
            </h2>
            <ul className="m-0 list-none p-0">
              {pinnedDocs.map((doc) => {
                const label = treeLabel(doc, fileNameOfPath(doc.path), view.labels);
                return (
                  <li key={doc.path} className="group flex items-center rounded-md hover:bg-zinc-200/50">
                    <button
                      type="button"
                      data-dm-pinned-doc={doc.path}
                      title={doc.path}
                      onClick={() => onOpenDoc(ws, doc.path)}
                      className="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-md pl-2 text-left text-[13px] text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-400"
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 16 16"
                        className="h-3.5 w-3.5 shrink-0 fill-accent-400 stroke-accent"
                        strokeWidth="1.2"
                        strokeLinejoin="round"
                      >
                        <path d="m8 2 1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z" />
                      </svg>
                      <span className="truncate">{label}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Unpin ${label}`}
                      title="Unpin"
                      onClick={() => togglePin(doc.path)}
                      className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 opacity-0 hover:bg-zinc-200 hover:text-zinc-900 focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 group-focus-within:opacity-100 group-hover:opacity-100"
                    >
                      <HeadIcon>
                        <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
                      </HeadIcon>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        <div className="flex shrink-0 items-center justify-between pb-0.5 pl-1.5 pt-2.5">
          <h2 className="dm-section-label">Files</h2>
          <div className="flex shrink-0 items-center">
            {/* storage#90: PERSISTENT, never hover-gated, and prefilled with
                the open document's folder, so "new doc next to this one" needs
                no second decision. */}
            {onNewDocument !== undefined ? (
              <button
                type="button"
                data-testid="files-new-document"
                aria-label="New document"
                title="New document"
                onClick={onNewDocument}
                className={HEAD_BUTTON}
              >
                <PlusIcon className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {/* #1648: absent unless the host has document delete and the
                caller edits the whole workspace. */}
            {onOpenDeletedFiles !== undefined ? (
              <button
                type="button"
                data-testid="files-deleted-files"
                aria-label="Deleted files…"
                title="Deleted files…"
                aria-haspopup="dialog"
                onClick={onOpenDeletedFiles}
                className={HEAD_BUTTON}
              >
                <HeadIcon>
                  <path d="M2.5 4.5h11M6.5 4.5V3h3v1.5M4 4.5l.6 8.5h6.8l.6-8.5M6.7 7v3.5M9.3 7v3.5" />
                </HeadIcon>
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Collapse all folders"
              title="Collapse all folders"
              onClick={onCollapseAll}
              className={HEAD_BUTTON}
            >
              <HeadIcon>
                <path d="m5 2.5 3 3 3-3M5 13.5l3-3 3 3M3 8h10" />
              </HeadIcon>
            </button>
            <ViewMenu view={view} onChange={changeView} />
          </div>
        </div>

        <div ref={treeBoxRef} className="flex-1">
          {filtering && docs !== undefined && matches.length === 0 ? (
            <div className="px-1.5 py-2 text-[13px] text-zinc-500">
              <p>No file names match.</p>
              <button
                type="button"
                onClick={() => onSearchText(filter.trim())}
                className="mt-1.5 rounded-md py-1 text-left font-semibold text-accent-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                Search inside documents for “{filter.trim()}”
              </button>
            </div>
          ) : (
            <TreeRowExtrasContext.Provider value={extras}>
              <WorkspaceFileTree
                {...tree}
                filter={filter}
                {...(view.sort === "recent" ? { rankOf: (path: string) => ranks.get(path) } : {})}
              />
            </TreeRowExtrasContext.Provider>
          )}
          {children}
        </div>
      </div>
    </>
  );
}
