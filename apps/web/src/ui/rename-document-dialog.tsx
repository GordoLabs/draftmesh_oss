// RenameDocumentDialog — renaming a document in place (issue #1734,
// specs/document-rename-design.md §3 and §4).
//
// The house confirm idiom (`delete-document-dialog.tsx`): portalled to
// `document.body`, focus-trapped through `useModalShell`, `role="dialog"`
// named by `aria-labelledby`, focus restored to whatever opened it. Focus
// starts in the Name field with the name selected.
//
// Nothing is read on open. The rename reads its base right before it sends
// (D6), after `beforeRename` (the layer's flush of the open document, D5) has
// settled, and re-reads and re-sends once on a 412. A refusal stays in the
// dialog, which stays open.
//
// The state machine (`useRenameForm`) and the body copy are exported for the
// phone sheet, which says the same words.

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { DaemonRequest } from "../connection/connection-store";
import {
  RENAME_LINKS_COPY,
  RENAME_SHARES_COPY,
  RENAME_UNSAVED_COPY,
  extensionOf,
  readRenameBase,
  renameDialogTitle,
  renameDocument,
  renameFailureMessage,
  renameNameError,
  renameTarget,
  stemOf,
  type RenameBaseResult,
  type RenamedDoc,
} from "../workspaces/doc-rename";
import { useModalShell } from "./modal-shell";

export interface RenameFormArgs {
  request: DaemonRequest;
  ws: string;
  path: string;
  /** The base read; defaults to a fresh read of the document. */
  readBase?: () => Promise<RenameBaseResult>;
  /** Runs before anything is sent; false refuses with D5's sentence and sends nothing. */
  beforeRename?: () => Promise<boolean>;
  onRenamed: (renamed: { to: string; updated: string[]; value: RenamedDoc }) => void;
  /** A refusal, a failure or a refused flush: the dialog stays open. */
  onRefused?: () => void;
}

export function useRenameForm(args: RenameFormArgs): {
  name: string;
  setName: (name: string) => void;
  /** D2's sentence for what is typed, null when it can be sent. Shown once the name has changed. */
  invalid: string | null;
  unchanged: boolean;
  pending: boolean;
  error: string | null;
  canSubmit: boolean;
  submit: () => void;
} {
  const { request, ws, path } = args;
  const argsRef = useRef(args);
  argsRef.current = args;
  const [name, setNameState] = useState(() => stemOf(path));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const liveRef = useRef(true);
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const invalid = renameNameError(path, name);
  const target = invalid === null ? renameTarget(path, name) : null;
  const unchanged = target === path;
  const canSubmit = !pending && invalid === null && !unchanged;

  const setName = useCallback((next: string): void => {
    setNameState(next);
    setError(null);
  }, []);

  const submit = useCallback((): void => {
    if (!canSubmit || target === null) return;
    const to = target;
    setPending(true);
    setError(null);
    void (async () => {
      const { beforeRename, readBase } = argsRef.current;
      let flushed = true;
      try {
        flushed = beforeRename === undefined ? true : await beforeRename();
      } catch {
        flushed = false;
      }
      if (!liveRef.current) return;
      if (!flushed) {
        setPending(false);
        setError(RENAME_UNSAVED_COPY);
        argsRef.current.onRefused?.();
        return;
      }
      const result = await renameDocument(
        request,
        ws,
        path,
        to,
        readBase ?? (() => readRenameBase(request, ws, path))
      );
      if (!liveRef.current) return;
      if (result.ok) {
        argsRef.current.onRenamed({ to: result.value.to, updated: result.value.updated, value: result.value });
        return;
      }
      setPending(false);
      setError(renameFailureMessage(result.failure, to));
      argsRef.current.onRefused?.();
    })();
  }, [canSubmit, target, request, ws, path]);

  return { name, setName, invalid: name === stemOf(path) ? null : invalid, unchanged, pending, error, canSubmit, submit };
}

/** The two sentences under the field, the same on desktop and phone. */
export function RenameConfirmBody(props: { paragraphClass: string }): JSX.Element {
  return (
    <>
      <p className={props.paragraphClass}>{RENAME_LINKS_COPY}</p>
      <p className={props.paragraphClass}>{RENAME_SHARES_COPY}</p>
    </>
  );
}

export interface RenameDocumentDialogProps extends RenameFormArgs {
  /** Cancel, Esc and the backdrop. Never called for a success. */
  onClose: () => void;
}

export function RenameDocumentDialog(props: RenameDocumentDialogProps): JSX.Element {
  const { path, onClose } = props;
  const titleId = useId();
  const bodyId = useId();
  const inputId = useId();
  const errorId = useId();
  const form = useRenameForm(props);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const ext = extensionOf(path);

  const closeCancelled = useCallback((): void => {
    if (form.pending) return;
    onClose();
  }, [form.pending, onClose]);

  const { dialogRef, handleKeyDown } = useModalShell(closeCancelled);

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const input = inputRef.current;
    if (input !== null) {
      input.focus();
      input.select();
    }
    return () => {
      const previous = previousFocusRef.current;
      if (previous !== null && previous.isConnected) previous.focus();
    };
  }, []);

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) closeCancelled();
  }

  function handleSubmit(e: FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    form.submit();
  }

  const message = form.error ?? form.invalid;

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
      data-dm-rename-document-backdrop="true"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-dm-rename-document-dialog={path}
        className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl"
      >
        <h2 id={titleId} className="break-words text-base font-semibold text-zinc-900">
          {renameDialogTitle(path)}
        </h2>
        <form onSubmit={handleSubmit} noValidate>
          <label htmlFor={inputId} className="mt-3 block text-sm font-medium text-zinc-700">
            Name
          </label>
          <div className="mt-1 flex items-center gap-1.5">
            <input
              id={inputId}
              ref={inputRef}
              type="text"
              value={form.name}
              onChange={(e) => form.setName(e.target.value)}
              disabled={form.pending}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={message !== null ? true : undefined}
              aria-describedby={message !== null ? errorId : undefined}
              data-dm-rename-input=""
              className="min-w-0 flex-1 rounded-md border border-zinc-300 px-3 py-2 text-sm text-zinc-900 focus:border-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
            />
            {ext !== "" ? (
              <span className="shrink-0 text-sm text-zinc-500" data-dm-rename-extension="">
                {ext}
              </span>
            ) : null}
          </div>
          {message !== null ? (
            <p id={errorId} role="alert" className="mt-2 text-sm text-red-600" data-dm-rename-error="">
              {message}
            </p>
          ) : null}
          <div id={bodyId}>
            <RenameConfirmBody paragraphClass="mt-3 text-sm text-zinc-700" />
          </div>

          <div className="mt-5 flex items-center justify-between gap-3">
            <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-zinc-500">
              {form.pending ? "Renaming…" : ""}
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={closeCancelled}
                disabled={form.pending}
                className="rounded-md border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!form.canSubmit}
                data-dm-rename-document-confirm="true"
                className="rounded-md border border-transparent bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-50"
              >
                {form.pending ? "Renaming…" : "Rename"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
