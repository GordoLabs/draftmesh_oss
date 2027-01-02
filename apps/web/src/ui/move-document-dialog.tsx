// "Move to…": choose the folder a document goes to. The keyboard's (and the
// phone's) way to do what dragging a row does, so it only asks; the rename
// layer performs the move and reports it.

import { useEffect, useId, useRef, useState, type FormEvent, type JSX } from "react";
import { createPortal } from "react-dom";
import { fileNameOf, folderOfPath } from "../workspaces/doc-delete";
import { useModalShell } from "./modal-shell";

export interface MoveDocumentDialogProps {
  path: string;
  /** Every folder that holds a document, without a trailing slash. */
  folders: readonly string[];
  /** "" is the top level. */
  onMove: (folder: string) => void;
  onClose: () => void;
}

export function MoveDocumentDialog(props: MoveDocumentDialogProps): JSX.Element {
  const { path, folders, onMove, onClose } = props;
  const titleId = useId();
  const selectId = useId();
  const here = folderOfPath(path);
  const choices = ["", ...[...folders].sort((a, b) => a.localeCompare(b, "en", { numeric: true }))].filter(
    (folder) => folder !== here
  );
  const [folder, setFolder] = useState(choices[0]);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const { dialogRef, handleKeyDown } = useModalShell(onClose);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    (selectRef.current ?? dialogRef.current?.querySelector("button"))?.focus();
    return () => {
      if (previous?.isConnected === true) previous.focus();
    };
  }, [dialogRef]);

  function onSubmit(e: FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (folder !== undefined) onMove(folder);
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-dm-move-document-dialog={path}
        className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-5 shadow-xl"
      >
        <h2 id={titleId} className="break-words text-base font-semibold text-zinc-900">
          Move "{fileNameOf(path)}"
        </h2>
        <form onSubmit={onSubmit}>
          {choices.length === 0 ? (
            <p className="mt-3 text-sm text-zinc-700">This workspace has no other folder yet.</p>
          ) : (
            <>
              <label htmlFor={selectId} className="mt-3 block text-sm font-medium text-zinc-700">
                Folder
              </label>
              <select
                id={selectId}
                ref={selectRef}
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                className="mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                {choices.map((choice) => (
                  <option key={choice} value={choice}>
                    {choice === "" ? "Top level" : choice}
                  </option>
                ))}
              </select>
              <p className="mt-3 text-sm text-zinc-700">
                Links to it from other documents in this workspace are updated.
              </p>
            </>
          )}
          <div className="mt-5 flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-zinc-200 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={folder === undefined}
              className="rounded-md border border-transparent bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 disabled:opacity-50"
            >
              Move
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
