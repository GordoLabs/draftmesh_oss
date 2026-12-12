// A deleted document's page (issue #1648, specs/document-delete-design.md §7).
//
// Reached by a deep link to a deleted document, or by the tab that was open
// when someone else deleted it: the document read answers `not_found`, exactly
// as it does for a path that never existed. What tells the two apart is the
// History read's `deleted` block (§4.4), which the host sends only to a caller
// allowed to read deleted files. So:
//
//   - the workspace listing offers this caller no deleted files (a host
//     without document delete, or a caller outside the deleted-file set):
//     no request is made and the existing moved-or-deleted state renders,
//     with no intermediate state, exactly as before;
//   - the block is absent (not deleted, or this caller may not know): the
//     existing state, unchanged;
//   - the block is there: "This document was deleted", who and when, Restore
//     document (only for a caller who may restore) and Version history, which
//     opens the History rail read-only;
//   - issue #1708 (specs/self-serve-purge-design.md section 4.8): the same
//     read says nothing is left of the path but a purge record (again only
//     to a caller who reads deleted files): "This document was purged", who
//     and when, and no control at all, because nothing can be restored.

import { useEffect, useState, type JSX, type ReactNode } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import {
  readDocumentFate,
  restoreDocument,
  restoreFailureMessage,
  type DeletedBlock,
  type DocumentFate,
} from "../workspaces/doc-delete";
import type { DocHistoryStore } from "../workspaces/doc-history-store";
import { HistoryPanel } from "./history-panel";
import { deletedPageLine, purgedPageLine } from "./deleted-document-line";

const BUTTON_CLASSES =
  "rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50";

export function DeletedDocumentGate(props: {
  ws: string;
  path: string;
  /** Absent (a direct render with no host wiring): the fallback, no request. */
  request?: DaemonRequest;
  docHistoryStore?: DocHistoryStore;
  /**
   * The listing says this caller may read this workspace's deleted files.
   * False: the fallback, and no request.
   */
  canReadDeleted: boolean;
  /** May this caller restore? An auditor reads the page without it. */
  canRestore: boolean;
  /** The document is live again: the shell re-reads it and re-lists the tree. */
  onRestored?: (ws: string, path: string) => void;
  /** The retained-edit download, when the tab held unsaved text. */
  retainedEdit?: ReactNode;
  /** The existing not-found state, rendered whenever this is not a deleted page. */
  fallback: JSX.Element;
  /** The History rail's attribution tier, as DocumentView passes it. */
  verifiedAccount?: boolean;
  now?: number;
}): JSX.Element {
  const { ws, path, request, docHistoryStore, fallback } = props;
  const active = props.canReadDeleted && request !== undefined;
  const [probe, setProbe] = useState<{ key: string; fate: DocumentFate } | null>(null);
  const key = `${ws}\u0000${path}`;

  useEffect(() => {
    if (!active || request === undefined) return;
    let live = true;
    void readDocumentFate(request, ws, path).then((fate) => {
      if (live) setProbe({ key: `${ws}\u0000${path}`, fate });
    });
    return () => {
      live = false;
    };
  }, [active, request, ws, path]);

  if (!active || request === undefined) return fallback;
  if (probe === null || probe.key !== key) {
    // One History read decides which page this is; say neither until it has.
    return (
      <div role="status" aria-live="polite" aria-busy="true" className="px-6 py-10 text-center">
        <p className="text-sm text-zinc-500">Opening document…</p>
      </div>
    );
  }
  if (probe.fate === null) return fallback;
  if (probe.fate.kind === "purged") {
    return (
      <div data-dm-doc-purged="" className="px-6 py-10">
        <div role="alert" className="text-center">
          <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">This document was purged</p>
          <p className="mt-2 text-sm text-zinc-600">{purgedPageLine(probe.fate.block, props.now ?? Date.now())}</p>
          <p className="mt-1 text-xs text-zinc-500">
            <code className="break-all">{path}</code>
          </p>
        </div>
      </div>
    );
  }
  return (
    <DeletedDocumentPage
      ws={ws}
      path={path}
      request={request}
      block={probe.fate.block}
      canRestore={props.canRestore}
      {...(docHistoryStore !== undefined ? { docHistoryStore } : {})}
      {...(props.onRestored !== undefined ? { onRestored: props.onRestored } : {})}
      retainedEdit={props.retainedEdit}
      verifiedAccount={props.verifiedAccount === true}
      now={props.now ?? Date.now()}
    />
  );
}

function DeletedDocumentPage(props: {
  ws: string;
  path: string;
  request: DaemonRequest;
  block: DeletedBlock;
  canRestore: boolean;
  docHistoryStore?: DocHistoryStore;
  onRestored?: (ws: string, path: string) => void;
  retainedEdit?: ReactNode;
  verifiedAccount: boolean;
  now: number;
}): JSX.Element {
  const { ws, path, request, block, docHistoryStore } = props;
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);

  function restore(): void {
    if (restoring) return;
    setRestoring(true);
    setError(null);
    void restoreDocument(request, ws, path).then((result) => {
      if (result.ok) {
        props.onRestored?.(ws, path);
        return;
      }
      setRestoring(false);
      setError(restoreFailureMessage(result.failure));
    });
  }

  function toggleHistory(): void {
    if (docHistoryStore === undefined) return;
    if (!historyOpen) void docHistoryStore.open(ws, path);
    else setPreview(null);
    setHistoryOpen(!historyOpen);
  }

  return (
    <div data-dm-doc-deleted="" className="px-6 py-10">
      <div role="alert" className="text-center">
        <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">This document was deleted</p>
        <p className="mt-2 text-sm text-zinc-600">{deletedPageLine(block, props.now)}</p>
        <p className="mt-1 text-xs text-zinc-500">
          <code className="break-all">{path}</code>
        </p>
      </div>
      {/* An edit retained when the editor had to be torn down is offered as
          what it is, a download. Text that could be KEPT is kept in the
          editor instead (DocumentView's deleted banner), never promised here. */}
      {props.retainedEdit !== undefined && props.retainedEdit !== null ? (
        <div className="mt-3 text-center text-sm text-zinc-700" data-dm-doc-deleted-retained="">
          {props.retainedEdit}
        </div>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {props.canRestore ? (
          <button
            type="button"
            onClick={restore}
            disabled={restoring}
            data-dm-doc-deleted-restore=""
            className={BUTTON_CLASSES}
          >
            {restoring ? "Restoring…" : "Restore document"}
          </button>
        ) : null}
        {docHistoryStore !== undefined ? (
          <button
            type="button"
            onClick={toggleHistory}
            aria-expanded={historyOpen}
            data-dm-doc-deleted-history=""
            className={BUTTON_CLASSES}
          >
            Version history
          </button>
        ) : null}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-3 text-center text-sm text-red-600" data-dm-doc-deleted-error="">
          {error}
        </p>
      ) : null}
      {historyOpen && docHistoryStore !== undefined ? (
        <div className="mx-auto mt-6 flex max-w-4xl flex-wrap items-start gap-6" data-dm-doc-deleted-rail="">
          <section aria-label="Version history" className="min-w-[18rem] flex-1">
            {/* Read-only (spec §7): preview works; the one write this page
                offers is Restore document above, so no row may restore. */}
            <HistoryPanel
              docHistoryStore={docHistoryStore}
              ws={ws}
              path={path}
              dirty={false}
              request={request}
              onRestored={() => {}}
              onPreviewContent={setPreview}
              verifiedAccount={props.verifiedAccount}
              canRestore={false}
            />
          </section>
          {preview !== null ? (
            <section aria-label="Version preview" className="min-w-[18rem] flex-[2]">
              <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-xs text-zinc-800">
                {preview}
              </pre>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
