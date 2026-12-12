// The desktop shell's document-delete layer (issue #1648,
// specs/document-delete-design.md §7; unit U6).
//
// One hook owns everything the shell would otherwise scatter: which document
// is being confirmed, the Deleted files dialog, and the toast with its
// ten-second Undo. The shell supplies the facts (the active workspace's
// authority over its deleted files, the open document, its delete guard) and
// what to do after an act lands; the tree, the document menu and the Files
// header only ever ASK through `requestDelete` / `openDeletedFiles`.
//
// DARK: what is offered comes from the workspace listing's `deletedFiles`
// (`DeletedFilesAuthority`): `null` on a host without document delete and for
// a caller outside the deleted-file set, where the shell passes none of the
// callbacks down, so no control renders and this layer requests nothing.
// `"view"` (an auditor) is offered the Deleted files list without Restore and
// no Delete; `"restore"` is offered all of it.
//
// UNSAVED EDITS. Asking to delete the OPEN document holds its saves first
// (the guard), so an autosave cannot land between the confirmation's fresh
// read and the delete and refuse it. The confirmation says the unsaved edits
// will be discarded. Cancel releases the hold and the edits go back on the
// autosave clock; a failed or refused delete leaves the confirmation open
// with the hold in place and Cancel still releases it. Once the delete lands
// the guard is told, and nothing may save that document again.

import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import {
  DELETE_UNDO_MS,
  deletedToast,
  restoreDocument,
  restoreFailureMessage,
  restoredToast,
  type DeletedFileItem,
  type DeletedFilesAuthority,
  type DocumentDeleteGuard,
} from "../workspaces/doc-delete";
import { DeleteDocumentDialog } from "./delete-document-dialog";
import { DeletedFilesDialog } from "./deleted-files-dialog";

export interface DocumentDeleteHost {
  request: DaemonRequest;
  /** The workspace the Files pane shows. */
  ws: string | null;
  /** That workspace's listing row: what this caller may do with its deleted files. */
  authority: DeletedFilesAuthority;
  /** The document on screen, null on the landing page. */
  openDoc: { ws: string; path: string } | null;
  /** The open document's guard, as DocumentView registered it. */
  guard: { readonly current: DocumentDeleteGuard | null };
  /** A delete landed. `wasOpen`: it was the document on screen. */
  onDeleted: (ws: string, path: string, wasOpen: boolean) => void;
  /** A restore landed. `open`: show it. */
  onRestored: (ws: string, path: string, open: boolean) => void;
  /** Open a deleted document's page (Deleted files → History). */
  onOpenDeletedDoc: (ws: string, path: string) => void;
}

interface Toast {
  id: number;
  message: string;
  tone: "status" | "alert";
  /** `wasOpen`: Undo re-opens only a document that was on screen when deleted. */
  undo: { ws: string; path: string; wasOpen: boolean } | null;
}

export function useDocumentDelete(host: DocumentDeleteHost): {
  /** Delete is offered: the caller may delete and restore in this workspace. */
  offered: boolean;
  /** The Deleted files list is offered (also to a caller who may only read it). */
  listOffered: boolean;
  requestDelete: (ws: string, path: string) => void;
  openDeletedFiles: () => void;
  /** Say "Restored <name>." for a restore that landed elsewhere (the deleted page). */
  notifyRestored: (path: string) => void;
  layer: JSX.Element | null;
} {
  const hostRef = useRef(host);
  hostRef.current = host;

  const [confirming, setConfirming] = useState<{ ws: string; path: string; unsaved: boolean; held: boolean } | null>(
    null
  );
  const [deletedFilesWs, setDeletedFilesWs] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [undoing, setUndoing] = useState(false);
  const toastIdRef = useRef(0);
  const undoRef = useRef<HTMLButtonElement | null>(null);

  const showToast = useCallback((message: string, tone: Toast["tone"], undo: Toast["undo"]): void => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message, tone, undo });
  }, []);

  // The listing stopped offering deleted files here (the host's switch went
  // off, the account or the workspace changed): nothing of this stays up.
  const authority = host.authority;
  useEffect(() => {
    if (authority !== null) return;
    setDeletedFilesWs(null);
    setToast((current) => (current !== null && current.undo !== null ? null : current));
  }, [authority]);

  // The toast (and its Undo) leaves after ten seconds of being left alone:
  // the clock stops while the pointer is over it or focus is inside it, and
  // starts again, with what was left, when both have gone. A refusal stays
  // until dismissed, because it is the only place that sentence is shown.
  const [paused, setPaused] = useState({ hover: false, focus: false });
  const remainingRef = useRef(DELETE_UNDO_MS);
  const toastId = toast?.id ?? null;
  const toastTone = toast?.tone ?? null;
  useEffect(() => {
    remainingRef.current = DELETE_UNDO_MS;
    setPaused({ hover: false, focus: false });
  }, [toastId]);
  const isPaused = paused.hover || paused.focus;
  useEffect(() => {
    if (toastId === null || toastTone === "alert" || isPaused) return;
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      setToast((current) => (current !== null && current.id === toastId ? null : current));
    }, remainingRef.current);
    return () => {
      clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAt));
    };
  }, [toastId, toastTone, isPaused]);

  // Focus goes to Undo when the toast that offers it appears: the dialog that
  // was just confirmed is gone, and its opener (the deleted row) with it, so
  // focus would otherwise fall to <body> with Undo ten seconds from leaving.
  // Focusing it also stops the clock (above) until focus moves on.
  const undoToastId = toast !== null && toast.undo !== null ? toast.id : null;
  useEffect(() => {
    if (undoToastId !== null) undoRef.current?.focus();
  }, [undoToastId]);

  const requestDelete = useCallback((ws: string, path: string): void => {
    const { openDoc, guard } = hostRef.current;
    const isOpen = openDoc !== null && openDoc.ws === ws && openDoc.path === path;
    const g = isOpen ? guard.current : null;
    const unsaved = g !== null && g.hasUnsaved();
    if (g !== null) g.hold(true);
    setConfirming({ ws, path, unsaved, held: g !== null });
  }, []);

  const openDeletedFiles = useCallback((): void => {
    const { ws, authority: current } = hostRef.current;
    if (ws !== null && current !== null) setDeletedFilesWs(ws);
  }, []);

  function cancelConfirm(): void {
    if (confirming === null) return;
    if (confirming.held) hostRef.current.guard.current?.hold(false);
    setConfirming(null);
  }

  function onDeleted(): void {
    if (confirming === null) return;
    const { ws, path } = confirming;
    const { openDoc, guard } = hostRef.current;
    const wasOpen = openDoc !== null && openDoc.ws === ws && openDoc.path === path;
    // The hold becomes final: nothing may save a deleted document.
    if (confirming.held) guard.current?.markDeleted();
    setConfirming(null);
    hostRef.current.onDeleted(ws, path, wasOpen);
    showToast(deletedToast(path), "status", { ws, path, wasOpen });
  }

  function undo(target: { ws: string; path: string; wasOpen: boolean }): void {
    if (undoing) return;
    setUndoing(true);
    void restoreDocument(hostRef.current.request, target.ws, target.path).then((result) => {
      setUndoing(false);
      if (!result.ok) {
        showToast(restoreFailureMessage(result.failure), "alert", null);
        return;
      }
      // Back to how it was: re-opened only if it was open when deleted.
      hostRef.current.onRestored(target.ws, target.path, target.wasOpen);
      showToast(restoredToast(target.path), "status", null);
    });
  }

  function onListRestored(ws: string, item: DeletedFileItem, listOpen: boolean): void {
    // A document opens (spec §7 "Restore") and the dialog closes to show it,
    // unless the user already closed the dialog and went elsewhere: then the
    // tree re-lists and the toast says so, and nothing is opened under them.
    // An image has no page to open, so the list stays.
    const open = item.kind === "document" && listOpen;
    if (open) setDeletedFilesWs(null);
    hostRef.current.onRestored(ws, item.path, open);
    showToast(restoredToast(item.path), "status", null);
  }

  const notifyRestored = useCallback(
    (path: string): void => showToast(restoredToast(path), "status", null),
    [showToast]
  );

  const layer =
    confirming === null && deletedFilesWs === null && toast === null ? null : (
      <>
        {confirming !== null ? (
          <DeleteDocumentDialog
            key={`${confirming.ws}\u0000${confirming.path}`}
            ws={confirming.ws}
            path={confirming.path}
            request={host.request}
            unsaved={confirming.unsaved}
            onDeleted={onDeleted}
            onClose={cancelConfirm}
          />
        ) : null}
        {deletedFilesWs !== null ? (
          <DeletedFilesDialog
            ws={deletedFilesWs}
            request={host.request}
            canRestore={authority === "restore"}
            onRestored={(item, listOpen) => onListRestored(deletedFilesWs, item, listOpen)}
            onOpenHistory={(path) => {
              const ws = deletedFilesWs;
              setDeletedFilesWs(null);
              hostRef.current.onOpenDeletedDoc(ws, path);
            }}
            onClose={() => setDeletedFilesWs(null)}
          />
        ) : null}
        {toast !== null ? (
          <div
            role={toast.tone === "alert" ? "alert" : "status"}
            aria-live={toast.tone === "alert" ? "assertive" : "polite"}
            data-dm-delete-toast=""
            onMouseEnter={() => setPaused((p) => ({ ...p, hover: true }))}
            onMouseLeave={() => setPaused((p) => ({ ...p, hover: false }))}
            onFocus={() => setPaused((p) => ({ ...p, focus: true }))}
            onBlur={(e) => {
              const next = e.relatedTarget;
              if (next instanceof Node && e.currentTarget.contains(next)) return;
              setPaused((p) => ({ ...p, focus: false }));
            }}
            className="fixed bottom-6 left-1/2 z-[70] flex max-w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-lg border border-zinc-200 bg-white px-4 py-2.5 text-sm text-zinc-800 shadow-lg"
          >
            <span className="min-w-0 break-words">{toast.message}</span>
            {toast.undo !== null ? (
              <button
                type="button"
                ref={undoRef}
                data-dm-delete-undo=""
                disabled={undoing}
                onClick={() => {
                  if (toast.undo !== null) undo(toast.undo);
                }}
                className="shrink-0 rounded-md px-2 py-1 text-sm font-semibold text-accent-700 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
              >
                {undoing ? "Restoring…" : "Undo"}
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setToast(null)}
              className="shrink-0 rounded-md px-1.5 py-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        ) : null}
      </>
    );

  return {
    offered: authority === "restore",
    listOffered: authority !== null,
    requestDelete,
    openDeletedFiles,
    notifyRestored,
    layer,
  };
}
