// The shell's document-rename layer (issue #1734,
// specs/document-rename-design.md §3; mirrors `document-delete-layer.tsx`).
//
// One hook owns which document is being renamed and the toast after. The
// shell supplies the facts (the open document and its guard, as DocumentView
// registered it for delete) and what to do once a rename lands; the tree, the
// document menu and the phone sheet only ever ASK through `requestRename`.
// A MOVE is the same act with another folder in the new path, so it lives here
// too: `moveDocument` (a dropped row) does it at once, `requestMove` ("Move to…")
// asks for the folder first. Both hold the open document the way a rename does,
// and the toast offers Undo, which moves it back.
// Whether Rename is offered at all (D3, `callerCanEdit`) is the shell's call.
//
// THE OPEN DOCUMENT (D5). Asking to rename it holds its saves at once, so no
// autosave lands while the dialog is up. Submitting flushes its pending edits
// past that hold (the guard's `flush`) and keeps the hold through the base
// read and the rename, so nothing commits in between and refuses it. Cancel,
// a refusal and a failed flush release the hold, and the edits go back on the
// autosave clock. Once the rename lands the guard is told: the OLD path is
// never saved again, and the shell moves the view to the new one.

import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import type { DocumentDeleteGuard } from "../workspaces/doc-delete";
import {
  RENAME_UNSAVED_COPY,
  movedPath,
  movedToast,
  readRenameBase,
  renameDocument,
  renameFailureMessage,
  renamedToast,
} from "../workspaces/doc-rename";
import { MoveDocumentDialog } from "./move-document-dialog";
import { RenameDocumentDialog } from "./rename-document-dialog";

/** How long the status toast stays when left alone (as delete's). */
export const RENAME_TOAST_MS = 10_000;

export interface DocumentRenameHost {
  request: DaemonRequest;
  /** The document on screen, null on the landing page. */
  openDoc: { ws: string; path: string } | null;
  /** The open document's guard, as DocumentView registered it. */
  guard: { readonly current: DocumentDeleteGuard | null };
  /** A rename landed. `wasOpen`: it was the document on screen. */
  onRenamed: (ws: string, from: string, to: string, wasOpen: boolean) => void;
  /** The folders a document of `ws` can move to. */
  foldersOf: (ws: string) => readonly string[];
}

interface Toast {
  id: number;
  message: string;
  failed?: boolean;
  undo?: () => void;
}

export function useDocumentRename(host: DocumentRenameHost): {
  requestRename: (ws: string, path: string) => void;
  requestMove: (ws: string, path: string) => void;
  moveDocument: (ws: string, path: string, folder: string) => void;
  layer: JSX.Element | null;
} {
  const hostRef = useRef(host);
  hostRef.current = host;

  const [renaming, setRenaming] = useState<{ ws: string; path: string; held: boolean } | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const toastIdRef = useRef(0);

  // The toast leaves after ten seconds of being left alone; the clock stops
  // while the pointer is over it or focus is inside it.
  const [paused, setPaused] = useState({ hover: false, focus: false });
  const remainingRef = useRef(RENAME_TOAST_MS);
  const toastId = toast?.id ?? null;
  useEffect(() => {
    remainingRef.current = RENAME_TOAST_MS;
    setPaused({ hover: false, focus: false });
  }, [toastId]);
  const isPaused = paused.hover || paused.focus;
  useEffect(() => {
    if (toastId === null || isPaused) return;
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      setToast((current) => (current !== null && current.id === toastId ? null : current));
    }, remainingRef.current);
    return () => {
      clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAt));
    };
  }, [toastId, isPaused]);

  const requestRename = useCallback((ws: string, path: string): void => {
    const { openDoc, guard } = hostRef.current;
    const isOpen = openDoc !== null && openDoc.ws === ws && openDoc.path === path;
    const g = isOpen ? guard.current : null;
    if (g !== null) g.hold(true);
    setRenaming({ ws, path, held: g !== null });
  }, []);

  const [moving, setMoving] = useState<{ ws: string; path: string } | null>(null);
  const requestMove = useCallback((ws: string, path: string): void => setMoving({ ws, path }), []);

  const showToast = useCallback((next: Omit<Toast, "id">): void => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, ...next });
  }, []);

  /** One at a time: a second drop while the first is on the wire is ignored. */
  const moveBusyRef = useRef(false);
  const move = useCallback(
    async (ws: string, from: string, to: string, undoable: boolean): Promise<void> => {
      if (moveBusyRef.current || from === to) return;
      moveBusyRef.current = true;
      const { request, openDoc, guard } = hostRef.current;
      const wasOpen = openDoc !== null && openDoc.ws === ws && openDoc.path === from;
      const g = wasOpen ? guard.current : null;
      try {
        g?.hold(true);
        const flushed = g === null || (g.flush !== undefined ? await g.flush() : !g.hasUnsaved());
        if (!flushed) {
          g?.hold(false);
          showToast({ message: RENAME_UNSAVED_COPY, failed: true });
          return;
        }
        const result = await renameDocument(request, ws, from, to, () => readRenameBase(request, ws, from));
        if (!result.ok) {
          g?.hold(false);
          showToast({ message: renameFailureMessage(result.failure, to), failed: true });
          return;
        }
        // Judged again: the person may have opened another document meanwhile.
        const now = hostRef.current.openDoc;
        const stillOpen = now !== null && now.ws === ws && now.path === from;
        if (g !== null) (g.markRenamed ?? g.markDeleted)();
        hostRef.current.onRenamed(ws, from, to, stillOpen);
        showToast({
          message: movedToast(from, to, result.value.updated.length),
          ...(undoable ? { undo: () => void move(ws, to, from, false) } : {}),
        });
      } catch {
        g?.hold(false);
        showToast({ message: RENAME_UNSAVED_COPY, failed: true });
      } finally {
        moveBusyRef.current = false;
      }
    },
    [showToast]
  );
  const moveDocument = useCallback(
    (ws: string, path: string, folder: string): void => void move(ws, path, movedPath(path, folder), true),
    [move]
  );

  const renamingRef = useRef(renaming);
  renamingRef.current = renaming;

  const beforeRename = useCallback(async (): Promise<boolean> => {
    const current = renamingRef.current;
    if (current === null || !current.held) return true;
    const g = hostRef.current.guard.current;
    if (g === null) return true;
    // Held again: a refusal before this attempt released it.
    g.hold(true);
    if (g.flush !== undefined) return g.flush();
    return !g.hasUnsaved();
  }, []);

  const release = useCallback((): void => {
    const current = renamingRef.current;
    if (current !== null && current.held) hostRef.current.guard.current?.hold(false);
  }, []);

  function cancel(): void {
    if (renaming === null) return;
    release();
    setRenaming(null);
  }

  function onRenamed(renamed: { to: string; updated: string[] }): void {
    if (renaming === null) return;
    const { ws, path } = renaming;
    const { openDoc, guard } = hostRef.current;
    const wasOpen = openDoc !== null && openDoc.ws === ws && openDoc.path === path;
    if (renaming.held) {
      const g = guard.current;
      if (g !== null) (g.markRenamed ?? g.markDeleted)();
    }
    setRenaming(null);
    hostRef.current.onRenamed(ws, path, renamed.to, wasOpen);
    showToast({ message: renamedToast(path, renamed.to, renamed.updated.length) });
  }

  const layer =
    renaming === null && moving === null && toast === null ? null : (
      <>
        {moving !== null ? (
          <MoveDocumentDialog
            key={`${moving.ws}\u0000${moving.path}`}
            path={moving.path}
            folders={host.foldersOf(moving.ws)}
            onMove={(folder) => {
              setMoving(null);
              moveDocument(moving.ws, moving.path, folder);
            }}
            onClose={() => setMoving(null)}
          />
        ) : null}
        {renaming !== null ? (
          <RenameDocumentDialog
            key={`${renaming.ws}\u0000${renaming.path}`}
            ws={renaming.ws}
            path={renaming.path}
            request={host.request}
            beforeRename={beforeRename}
            onRefused={release}
            onRenamed={onRenamed}
            onClose={cancel}
          />
        ) : null}
        {toast !== null ? (
          <div
            role={toast.failed === true ? "alert" : "status"}
            aria-live={toast.failed === true ? "assertive" : "polite"}
            data-dm-rename-toast=""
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
            {toast.undo !== undefined ? (
              <button
                type="button"
                onClick={() => {
                  const undo = toast.undo;
                  setToast(null);
                  undo?.();
                }}
                className="shrink-0 rounded-md px-1.5 py-1 font-semibold text-accent-700 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                Undo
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

  return { requestRename, requestMove, moveDocument, layer };
}
