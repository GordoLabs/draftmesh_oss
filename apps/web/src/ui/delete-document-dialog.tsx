// DeleteDocumentDialog — the confirmation for deleting a document (issue
// #1648, specs/document-delete-design.md §7; unit U6).
//
// The house confirm idiom (`admin-confirm-dialog.tsx`): portalled to
// `document.body`, focus-trapped through `useModalShell`, `role="dialog"`
// named by `aria-labelledby`, first focus on Cancel and never on the
// destructive control, focus restored to whatever opened it.
//
// Opening it reads the document fresh. That read gives the delete its base
// version (a person never deletes bytes they have not seen: an edit that lands
// in between refuses the delete with 412) and the open markers to count. If
// the read fails the dialog says so and offers no Delete.
//
// The copy is the spec's, shared with the phone sheet through
// `workspaces/doc-delete.ts`.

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
  CANT_REACH_COPY,
  DELETE_CONFIRM_KEPT_PREFIX,
  DELETE_CONFIRM_LEAVES,
  DELETE_UNSAVED_COPY,
  deleteConfirmTitle,
  deleteCountsLine,
  deleteDocument,
  deleteFailureMessage,
  readDeleteBase,
  type DeleteBase,
  type DeletedDoc,
} from "../workspaces/doc-delete";
import { useModalShell } from "./modal-shell";

export type DeleteReadState =
  | { status: "reading" }
  | { status: "ready"; base: DeleteBase }
  | { status: "unreadable"; message: string };

/**
 * The confirmation's state machine, shared by the desktop dialog and the
 * phone sheet: the fresh read on open, the delete, and what a refusal leaves.
 * A 412 retires the Delete control: the base it held is no longer the
 * document, and the sentence says to open it and start again.
 */
export function useDeleteConfirmation(args: {
  request: DaemonRequest;
  ws: string;
  path: string;
  onDeleted: (deleted: DeletedDoc) => void;
}): {
  read: DeleteReadState;
  pending: boolean;
  error: string | null;
  /** False once a refusal has made the held base useless. */
  canConfirm: boolean;
  confirm: () => void;
} {
  const { request, ws, path, onDeleted } = args;
  const [read, setRead] = useState<DeleteReadState>({ status: "reading" });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retired, setRetired] = useState(false);
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;

  useEffect(() => {
    let live = true;
    setRead({ status: "reading" });
    setError(null);
    setRetired(false);
    void readDeleteBase(request, ws, path).then((result) => {
      if (!live) return;
      if (result.ok) {
        setRead({ status: "ready", base: result.value });
        return;
      }
      setRead({
        status: "unreadable",
        message: result.failure.kind === "envelope" ? result.failure.envelope.message : CANT_REACH_COPY,
      });
    });
    return () => {
      live = false;
    };
  }, [request, ws, path]);

  const liveRef = useRef(true);
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const confirm = useCallback((): void => {
    if (pending || retired || read.status !== "ready") return;
    setPending(true);
    setError(null);
    void deleteDocument(request, ws, path, read.base.versionId).then((result) => {
      if (!liveRef.current) return;
      if (result.ok) {
        onDeletedRef.current(result.value);
        return;
      }
      setPending(false);
      setError(deleteFailureMessage(result.failure));
      if (result.failure.kind === "envelope" && result.failure.envelope.code === "precondition_failed") {
        setRetired(true);
      }
    });
  }, [pending, retired, read, request, ws, path]);

  return { read, pending, error, canConfirm: read.status === "ready" && !retired, confirm };
}

/** The consequence copy, the same paragraphs on desktop and phone. */
export function DeleteConfirmBody(props: {
  read: DeleteReadState;
  unsaved: boolean;
  /** Tailwind classes for one paragraph. */
  paragraphClass: string;
}): JSX.Element {
  const { read, unsaved, paragraphClass } = props;
  if (read.status === "reading") {
    return (
      <p role="status" aria-live="polite" className={paragraphClass} data-dm-delete-reading="">
        Checking the document…
      </p>
    );
  }
  if (read.status === "unreadable") {
    return (
      <p role="alert" className={paragraphClass} data-dm-delete-unreadable="">
        {read.message}
      </p>
    );
  }
  const countsLine = deleteCountsLine(read.base.counts);
  return (
    <>
      <p className={paragraphClass}>{DELETE_CONFIRM_LEAVES}</p>
      {countsLine !== null ? (
        <p className={paragraphClass} data-dm-delete-counts="">
          {countsLine}
        </p>
      ) : null}
      {unsaved ? (
        <p className={paragraphClass} data-dm-delete-unsaved="">
          {DELETE_UNSAVED_COPY}
        </p>
      ) : null}
      <p className={paragraphClass}>
        {DELETE_CONFIRM_KEPT_PREFIX}
        <strong className="font-semibold">Deleted files</strong>.
      </p>
    </>
  );
}

export interface DeleteDocumentDialogProps {
  ws: string;
  path: string;
  request: DaemonRequest;
  /** The open document holds edits that were never saved: say they go. */
  unsaved?: boolean;
  onDeleted: (deleted: DeletedDoc) => void;
  /** Cancel, Esc and the backdrop. Never called for a success. */
  onClose: () => void;
}

export function DeleteDocumentDialog(props: DeleteDocumentDialogProps): JSX.Element {
  const { ws, path, request, onDeleted, onClose } = props;
  const titleId = useId();
  const bodyId = useId();
  const { read, pending, error, canConfirm, confirm } = useDeleteConfirmation({ request, ws, path, onDeleted });
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const closeCancelled = useCallback((): void => {
    if (pending) return;
    onClose();
  }, [pending, onClose]);

  const { dialogRef, handleKeyDown } = useModalShell(closeCancelled);

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    return () => {
      const previous = previousFocusRef.current;
      if (previous !== null && previous.isConnected) previous.focus();
    };
  }, []);

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) closeCancelled();
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
      data-dm-delete-document-backdrop="true"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-dm-delete-document-dialog={path}
        className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl"
      >
        <h2 id={titleId} className="break-words text-base font-semibold text-zinc-900">
          {deleteConfirmTitle(path)}
        </h2>
        <div id={bodyId}>
          <DeleteConfirmBody read={read} unsaved={props.unsaved === true} paragraphClass="mt-3 text-sm text-zinc-700" />
        </div>

        {error !== null ? (
          <p role="alert" className="mt-3 text-sm text-red-600" data-dm-delete-error="">
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex items-center justify-between gap-3">
          <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-zinc-500">
            {pending ? "Deleting…" : ""}
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              ref={cancelRef}
              onClick={closeCancelled}
              disabled={pending}
              className="rounded-md border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
            >
              Cancel
            </button>
            {canConfirm ? (
              <button
                type="button"
                onClick={confirm}
                disabled={pending}
                aria-disabled={pending}
                data-dm-delete-document-confirm="true"
                className="rounded-md border border-transparent bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-60"
              >
                {pending ? "Deleting…" : "Delete"}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
