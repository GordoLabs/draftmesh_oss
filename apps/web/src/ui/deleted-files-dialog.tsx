// DeletedFilesDialog — what was deleted from a workspace, and the way back
// (issue #1648, specs/document-delete-design.md §7 "Deleted files"; unit U6).
//
// Fetched when it opens and never before: the shell fires nothing on mount.
// Each row is the file's name, its folder, who deleted it and when, Restore,
// and for a document History (which opens the deleted document's page, where
// the read-only History rail lives). A caller who may read the list and not
// restore (an auditor) gets the rows without Restore: absent, never disabled.
// A row the host marks outside its history window can be neither restored
// nor read, so it is not listed.

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { DaemonRequest } from "../connection/connection-store";
import {
  DELETED_EMPTY_COPY,
  deletedListFailureMessage,
  fileNameOf,
  folderOfPath,
  listDeletedFiles,
  restoreDocument,
  restoreFailureMessage,
  type DeletedFileItem,
} from "../workspaces/doc-delete";
import { useModalShell } from "./modal-shell";
import { relativeTimeTitle } from "./relative-time";

export type DeletedFilesState =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | {
      status: "loaded";
      items: DeletedFileItem[];
      nextCursor: string | null;
      loadingMore: boolean;
      /** How many pages of the list are on screen (1 after the first load). */
      pages: number;
      /** A later page that would not load; the rows already shown stay. */
      moreError: string | null;
    };

/**
 * The Deleted files list for one workspace: first page on mount, more on
 * request, and one restore at a time. A restored row leaves the list; a
 * refused restore keeps its row and says why beneath it.
 */
export function useDeletedFiles(args: {
  request: DaemonRequest;
  ws: string;
  /**
   * A restore LANDED. Reported even when the list has been closed meanwhile
   * (`listOpen: false`): the file is live again whatever the user is looking
   * at, so the shell must still re-list and say so.
   */
  onRestored: (item: DeletedFileItem, listOpen: boolean) => void;
}): {
  state: DeletedFilesState;
  /** A list-level sentence: the row a refused restore named is gone. */
  notice: string | null;
  restoringPath: string | null;
  restoreError: { path: string; message: string } | null;
  loadMore: () => void;
  retry: () => void;
  restore: (item: DeletedFileItem) => void;
} {
  const { request, ws, onRestored } = args;
  const [state, setState] = useState<DeletedFilesState>({ status: "loading" });
  const [restoringPath, setRestoringPath] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<{ path: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const generationRef = useRef(0);
  const onRestoredRef = useRef(onRestored);
  onRestoredRef.current = onRestored;

  useEffect(() => {
    generationRef.current += 1;
    const gen = generationRef.current;
    setState({ status: "loading" });
    void listDeletedFiles(request, ws, null).then((result) => {
      if (gen !== generationRef.current) return;
      if (!result.ok) {
        setState({ status: "failed", message: deletedListFailureMessage(result.failure) });
        return;
      }
      setState({
        status: "loaded",
        items: result.value.items,
        nextCursor: result.value.nextCursor,
        loadingMore: false,
        pages: 1,
        moreError: null,
      });
    });
    return () => {
      generationRef.current += 1;
    };
  }, [request, ws, attempt]);

  const loadMore = useCallback((): void => {
    if (state.status !== "loaded" || state.nextCursor === null || state.loadingMore) return;
    const gen = generationRef.current;
    const cursor = state.nextCursor;
    setState({ ...state, loadingMore: true, moreError: null });
    void listDeletedFiles(request, ws, cursor).then((result) => {
      if (gen !== generationRef.current) return;
      setState((prev) => {
        if (prev.status !== "loaded") return prev;
        if (!result.ok) {
          return { ...prev, loadingMore: false, moreError: deletedListFailureMessage(result.failure) };
        }
        const seen = new Set(prev.items.map((item) => item.path));
        return {
          ...prev,
          items: [...prev.items, ...result.value.items.filter((item) => !seen.has(item.path))],
          nextCursor: result.value.nextCursor,
          loadingMore: false,
          pages: prev.pages + 1,
          moreError: null,
        };
      });
    });
  }, [state, request, ws]);

  const restore = useCallback(
    (item: DeletedFileItem): void => {
      if (restoringPath !== null) return;
      setRestoringPath(item.path);
      setRestoreError(null);
      setNotice(null);
      void restoreDocument(request, ws, item.path).then((result) => {
        // The restore's OUTCOME is a fact about the workspace, not about this
        // list: a landed one is reported even after the list unmounted (the
        // old generation check dropped it, leaving no re-list and no word).
        if (result.ok) onRestoredRef.current(item, mountedRef.current);
        if (!mountedRef.current) return;
        setRestoringPath(null);
        if (!result.ok) {
          if (result.failure.kind === "envelope" && result.failure.envelope.code === "not_found") {
            // No longer restorable (restored or re-created by someone else,
            // or past the window): the row is stale. Say so and re-fetch.
            setNotice(restoreFailureMessage(result.failure));
            setAttempt((n) => n + 1);
            return;
          }
          setRestoreError({ path: item.path, message: restoreFailureMessage(result.failure) });
          return;
        }
        setState((prev) =>
          prev.status === "loaded"
            ? { ...prev, items: prev.items.filter((row) => row.path !== item.path) }
            : prev
        );
      });
    },
    [restoringPath, request, ws]
  );

  const retry = useCallback((): void => setAttempt((n) => n + 1), []);

  return { state, notice, restoringPath, restoreError, loadMore, retry, restore };
}

/** "Deleted by Dana Whitfield · 3 days ago" — the row's one sentence. */
export function deletedRowLine(item: DeletedFileItem, now: number): string {
  const when = relativeTimeTitle(item.deletedAt, now);
  const who = item.deletedByName === "" ? "Deleted" : `Deleted by ${item.deletedByName}`;
  return when === "" ? who : `${who} · ${when}`;
}

export interface DeletedFilesDialogProps {
  ws: string;
  request: DaemonRequest;
  /** May this caller restore? False draws the list with no Restore at all. */
  canRestore: boolean;
  /** A file came back; `listOpen` false when this dialog closed before it landed. */
  onRestored: (item: DeletedFileItem, listOpen: boolean) => void;
  /** Open a deleted DOCUMENT's page (its History). Closes the dialog. */
  onOpenHistory: (path: string) => void;
  onClose: () => void;
  /** Test seam for the relative time. */
  now?: number;
}

export function DeletedFilesDialog(props: DeletedFilesDialogProps): JSX.Element {
  const { ws, request, canRestore, onRestored, onOpenHistory, onClose } = props;
  const titleId = useId();
  const now = props.now ?? Date.now();
  const { state, notice, restoringPath, restoreError, loadMore, retry, restore } = useDeletedFiles({
    request,
    ws,
    onRestored,
  });
  // A row outside the host's history window can be neither restored nor read.
  const rows = state.status === "loaded" ? state.items.filter((item) => !item.outsideHistoryWindow) : [];
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const { dialogRef, handleKeyDown } = useModalShell(onClose);

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      const previous = previousFocusRef.current;
      if (previous !== null && previous.isConnected) previous.focus();
    };
  }, []);

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) onClose();
  }

  const rowButton =
    "rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50";

  let body: JSX.Element;
  if (state.status === "loading") {
    body = (
      <p role="status" aria-live="polite" aria-busy="true" className="py-6 text-center text-sm text-zinc-500">
        Loading deleted files…
      </p>
    );
  } else if (state.status === "failed") {
    body = (
      <div role="alert" className="py-6 text-center text-sm text-zinc-700" data-dm-deleted-files-error="">
        <p>{state.message}</p>
        <button type="button" onClick={retry} className={rowButton + " mt-3"}>
          Try again
        </button>
      </div>
    );
  } else if (rows.length === 0 && state.nextCursor === null) {
    body = (
      <p className="py-6 text-center text-sm text-zinc-500" data-dm-deleted-files-empty="">
        {DELETED_EMPTY_COPY}
      </p>
    );
  } else {
    body = (
      <>
        <ul className="m-0 list-none divide-y divide-zinc-100 p-0" aria-labelledby={titleId}>
          {rows.map((item) => {
            const name = fileNameOf(item.path);
            const folder = folderOfPath(item.path);
            const refused = restoreError !== null && restoreError.path === item.path ? restoreError.message : null;
            return (
              <li key={item.path} data-dm-deleted-file={item.path} className="py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-zinc-900">{name}</p>
                    {folder !== "" ? (
                      <p className="truncate font-mono text-[11px] text-zinc-500">{folder}</p>
                    ) : null}
                    <p className="mt-0.5 text-xs text-zinc-500">{deletedRowLine(item, now)}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {item.kind === "document" ? (
                      <button
                        type="button"
                        aria-label={`History of ${name}`}
                        data-dm-deleted-history={item.path}
                        onClick={() => onOpenHistory(item.path)}
                        className={rowButton}
                      >
                        History
                      </button>
                    ) : null}
                    {canRestore ? (
                      <button
                        type="button"
                        aria-label={`Restore ${name}`}
                        data-dm-deleted-restore={item.path}
                        disabled={restoringPath !== null}
                        onClick={() => restore(item)}
                        className={rowButton}
                      >
                        {restoringPath === item.path ? "Restoring…" : "Restore"}
                      </button>
                    ) : null}
                  </div>
                </div>
                {refused !== null ? (
                  <p role="alert" className="mt-1.5 text-xs text-red-600" data-dm-deleted-restore-error={item.path}>
                    {refused}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
        {state.moreError !== null ? (
          <p role="alert" className="mt-2 text-xs text-red-600">
            {state.moreError}
          </p>
        ) : null}
        {state.nextCursor !== null ? (
          <button
            type="button"
            onClick={loadMore}
            disabled={state.loadingMore}
            data-dm-deleted-files-more=""
            className={rowButton + " mt-3"}
          >
            {state.loadingMore ? "Loading…" : "Show more"}
          </button>
        ) : null}
      </>
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
      data-dm-deleted-files-backdrop="true"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-dm-deleted-files-dialog="true"
        className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-xl border border-zinc-200 bg-white p-5 shadow-xl"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-base font-semibold text-zinc-900">
            Deleted files
          </h2>
          <button
            type="button"
            ref={closeRef}
            onClick={onClose}
            className="rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            Close
          </button>
        </div>
        <div className="dm-scroll mt-3 min-h-0 flex-1 overflow-y-auto">
          {notice !== null ? (
            <p role="alert" className="mb-2 text-sm text-zinc-700" data-dm-deleted-files-notice="">
              {notice}
            </p>
          ) : null}
          {body}
        </div>
      </div>
    </div>,
    document.body
  );
}
