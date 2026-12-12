import { useState, type JSX } from "react";
import type { Annotation } from "@draftmesh/contracts";
import type { ListFailure } from "../../workspaces/list-failure";
import type { DocExportFormat } from "../../workspaces/doc-export";
import type { MarkerOp } from "../../workspaces/marker-op-store";
import { isReviewerSeatRefusal, REVIEWER_SEAT_REFUSAL } from "../../workspaces/approval-failure-message";
import type { PmAnchorFailureReason } from "../../editor/pm/pm-selection-anchor";
import type { ThreadFilter } from "../comments-filters";
import { RETRY_BUTTON_CLASSES } from "../workspace-screens";
import type { DocReadState, DocReadStore } from "../../workspaces/doc-read-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import { editRecoveryKey, readEditRecovery } from "../../workspaces/edit-recovery";
import { isDocGoneFailure } from "../../workspaces/doc-gone";
import { downloadRecovery } from "./helpers";
import type { DaemonRequest } from "../../connection/connection-store";
import type { DocHistoryStore } from "../../workspaces/doc-history-store";
import { DeletedDocumentGate } from "../deleted-document-view";
import { DELETED_UNSAVED_KEPT_COPY } from "../../workspaces/doc-delete";

// ---------------------------------------------------------------------------
// Error state for a failed document read
// ---------------------------------------------------------------------------

/** Error state for a failed document read. */
export function DocumentErrorView(props: {
  failure: ListFailure;
  onRetry: () => void;
}): JSX.Element {
  if (props.failure.kind === "envelope") {
    const { envelope } = props.failure;
    return (
      <div role="alert" className="px-6 py-10 text-center">
        {/* Envelope message verbatim — never re-derived. */}
        <p className="text-sm text-zinc-600">{envelope.message}</p>
        {envelope.retryable ? (
          <button type="button" onClick={props.onRetry} className={RETRY_BUTTON_CLASSES}>
            Try again
          </button>
        ) : null}
      </div>
    );
  }

  // Unreachable failure
  return (
    <div role="alert" className="px-6 py-10 text-center">
      <p className="text-sm text-zinc-600">Can&apos;t reach DraftMesh right now.</p>
      <button type="button" onClick={props.onRetry} className={RETRY_BUTTON_CLASSES}>
        Try again
      </button>
    </div>
  );
}

/**
 * Issue #602: the open document's read answered `not_found` — it was renamed,
 * moved or deleted since it was opened, or a link named a file that no longer
 * exists. The bare envelope ("Not found",
 * no button) left the user with no way out; this names the path, says what
 * happened, and offers the way back — plus the likely new name when the
 * Files tree's re-list shows exactly one new path.
 */
export function DocumentGoneView(props: {
  path: string;
  onGoHome?: () => void;
  movedTo?: string | null;
  onOpenMoved?: () => void;
}): JSX.Element {
  const movedTo = props.movedTo ?? null;
  const movedName = movedTo === null ? null : (movedTo.split("/").pop() ?? movedTo);
  return (
    <div role="alert" data-dm-doc-gone="" className="px-6 py-10 text-center">
      <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
        This document was moved or deleted
      </p>
      <p className="mt-2 text-sm text-zinc-600">
        <code className="break-all">{props.path}</code> is no longer in this workspace.
      </p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {movedName !== null && props.onOpenMoved !== undefined ? (
          <button type="button" onClick={props.onOpenMoved} className={RETRY_BUTTON_CLASSES + " mt-0"}>
            Open {movedName}
          </button>
        ) : null}
        {props.onGoHome !== undefined ? (
          <button type="button" onClick={props.onGoHome} className={RETRY_BUTTON_CLASSES + " mt-0"}>
            Back to workspace
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Issue #1648 (spec §7): the open document was deleted while this tab held it
 * — "This document was deleted", who and when where the host said, and the
 * promise the view keeps: the unsaved text is still in the editor. Restore
 * document is the one write offered, and only to a caller who may restore.
 * `onRestore` resolves null on success, or the refusal's sentence.
 */
export function DeletedWhileEditingBanner(props: {
  line: string;
  canRestore: boolean;
  onRestore: () => Promise<string | null>;
}): JSX.Element {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div
      role="alert"
      data-dm-doc-deleted-editing=""
      className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
    >
      <p className="font-medium">This document was deleted</p>
      <p className="mt-1">{props.line}</p>
      <p className="mt-1">{DELETED_UNSAVED_KEPT_COPY}</p>
      {props.canRestore ? (
        <div className="mt-2">
          <button
            type="button"
            disabled={pending}
            data-dm-doc-deleted-editing-restore=""
            onClick={() => {
              if (pending) return;
              setPending(true);
              setError(null);
              void props.onRestore().then((refused) => {
                setPending(false);
                setError(refused);
              });
            }}
            className="rounded bg-amber-800 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2 disabled:opacity-60"
          >
            {pending ? "Restoring…" : "Restore document"}
          </button>
        </div>
      ) : null}
      {error !== null ? <p className="mt-2 text-xs text-red-700">{error}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Save failure banner (non-blocking, non-modal — buffer stays in the editor)
// ---------------------------------------------------------------------------

function SaveFailureBanner(props: {
  failure: ListFailure;
  onRetry: () => void;
}): JSX.Element {
  if (props.failure.kind === "envelope") {
    const { envelope } = props.failure;
    return (
      <div
        role="status"
        aria-live="polite"
        className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
      >
        {/* The outcome is stated HERE, not in the envelope. This banner only
            renders for a save that was in flight and failed, so it can say so
            for every code; the contract's shared messages cannot, because the
            same codes answer guest reads and MCP handshakes (see the layer
            invariant in error-policy.ts). The envelope keeps the diagnosis and
            the recovery step, rendered verbatim below. */}
        <p>Your changes weren&apos;t saved.</p>
        {/* Issue #428: a Reviewer seat's refusal names what the seat can do —
            the envelope's generic "You don't have access" would send them to
            ask a document owner for a grant that cannot lift it. */}
        <p>{isReviewerSeatRefusal(props.failure) ? REVIEWER_SEAT_REFUSAL : envelope.message}</p>
        {envelope.retryable ? (
          <button
            type="button"
            onClick={props.onRetry}
            className="mt-2 rounded bg-amber-800 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2"
          >
            Try again
          </button>
        ) : null}
      </div>
    );
  }
  // Unreachable
  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
    >
      <p>Can&apos;t reach DraftMesh right now.</p>
      <button
        type="button"
        onClick={props.onRetry}
        className="mt-2 rounded bg-amber-800 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2"
      >
        Try again
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Marker-op failure banners (non-blocking; composing text is always preserved)
// ---------------------------------------------------------------------------

function MarkerStaleBanner(props: {
  failure: ListFailure;
  onRetry: () => void;
}): JSX.Element {
  const message =
    props.failure.kind === "envelope"
      ? props.failure.envelope.message
      : "This document changed since you loaded it";
  return (
    <div
      role="status"
      aria-live="polite"
      className="mt-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800"
    >
      {/* Envelope message verbatim — never re-derived. */}
      <p>{message}</p>
      <p className="mt-1 text-xs text-blue-700">Catching up — your comment is kept.</p>
      <button
        type="button"
        onClick={props.onRetry}
        className="mt-2 rounded bg-blue-800 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
      >
        Try again
      </button>
    </div>
  );
}

/**
 * Review iteration 1 required-fix #4: the daemon durably accepted an
 * add/reply/resolve, but the follow-up refresh that fetches its canonical
 * content failed (transport/unreachable) — the comment/reply/resolve is NOT
 * lost (it's on disk), but this client can't yet show it, so editing stays
 * locked (`markerAdopt.editingLocked`) until a retry succeeds. Ports the same
 * "Couldn't load latest / Retry" shape used elsewhere for the 412 stale-save
 * follow-up GET.
 *
 * Review iteration 2: this banner used to be unreachable — the follow-up
 * refresh used to be `docReadStore.silentRefresh()`, whose failure flips the
 * SHARED `docReadStore` status to "failed", which this component's own
 * top-level render switch (`case "failed"`) intercepts before ever reaching
 * the `"loaded"` branch this banner lives in, unmounting the whole editor and
 * showing the full-page `DocumentErrorView` instead. `use-marker-op-adopt.ts`
 * now uses `docReadStore.trySilentRefresh()` — a variant that never touches
 * the shared status on failure — so `state.status` simply stays `"loaded"`
 * throughout an adopt failure and this banner renders as designed. Exported
 * so `editor-shell.tsx` can reuse the exact same affordance (parity fix).
 */
export function MarkerAdoptFailureBanner(props: {
  // #250: widened from a hand-listed union to `MarkerOp["kind"]` so a new op
  // kind is a compile error here (a missing verb) rather than a banner that
  // silently says "resolve" for something else.
  op: MarkerOp["kind"];
  onRetry: () => void;
}): JSX.Element {
  const verb =
    props.op === "add"
      ? "comment"
      : props.op === "addSuggestion"
        ? "suggestion"
        : props.op === "addQuestion"
          ? "question"
          : props.op === "reply" || props.op === "editReply"
            ? "reply"
            : props.op === "withdrawReply"
              ? "withdrawal"
            : props.op === "answer"
              ? "answer"
              : props.op === "assign"
                ? "assignment"
                : props.op === "liftRequirement"
                  ? "requirement change"
                : props.op === "accept"
                  ? "acceptance"
                  : props.op === "reject"
                    ? "rejection"
                    : props.op === "reopen"
                      ? "reopen"
                      : "resolve";
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="mt-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
      data-dm-adopt-failed
    >
      <p>Your {verb} was saved, but we couldn&apos;t load the document&apos;s latest content to show it here.</p>
      <p className="mt-1 text-xs text-red-700">Editing is paused until this is resolved.</p>
      <button
        type="button"
        onClick={props.onRetry}
        className="mt-2 rounded bg-red-800 px-3 py-1 text-xs font-medium text-white hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-2"
      >
        Retry
      </button>
    </div>
  );
}

/**
 * Shared reason string for the mode-control buttons' `title` while
 * `pmSerializeFailed` blocks switchMode's null-bail (Viewing/Suggesting/code
 * toggle all route through switchMode, so all three are dead clicks in this
 * state) — kept in one place so the buttons' tooltip text and
 * PmSerializeFailureBanner's own copy can't drift apart.
 */
const PM_SERIALIZE_BLOCKED_REASON =
  "Can't switch views — your last edit couldn't be saved. Undo it or reload this document to continue.";

/**
 * Popup disabled-reason copy for the PM-surface anchor path (see
 * `pmSuggestActive` below — live since Phase 2b mounted PmEditor for
 * Suggesting). Kept as named constants so the tooltip text can't drift from
 * `pmAnchorFailureMessage`'s mapping.
 */
const PM_ANCHOR_PENDING_REGION_REASON = "Finish or move past your pending edit first";
const PM_ANCHOR_MULTI_BLOCK_REASON = "Select within a single block";
const PM_ANCHOR_MARKER_SPAN_REASON = "Selection touches a comment marker";
const PM_ANCHOR_UNMAPPABLE_REASON = "This content can't be quoted";

/**
 * Issue #434: what the read-mode selection menu says when Comment/Ask was
 * clicked but the selection could not be mapped back to the document source.
 * Before this the click simply did nothing.
 */
function unmappableSelectionNotice(kind: "comment" | "question"): string {
  const what = kind === "comment" ? "a comment" : "a question";
  return `Couldn't attach ${what} to this selection. Try selecting a shorter phrase, or comment on the whole paragraph.`;
}

/**
 * Maps a `pmSelectionToAnchor` failure reason to the popup's disabled-reason
 * tooltip text. "empty" has no message: the popup is already gated on a
 * non-collapsed native DOM selection, so there's no user-facing state where
 * a PM-level "empty" reason would need its own copy.
 */
function pmAnchorFailureMessage(reason: PmAnchorFailureReason): string | undefined {
  switch (reason) {
    case "pending-region":
      return PM_ANCHOR_PENDING_REGION_REASON;
    case "multi-block":
      return PM_ANCHOR_MULTI_BLOCK_REASON;
    case "marker-span":
      return PM_ANCHOR_MARKER_SPAN_REASON;
    case "unmappable":
      return PM_ANCHOR_UNMAPPABLE_REASON;
    case "empty":
      return undefined;
  }
}

/**
 * Defensive contract: shown whenever PmEditor's serialize() threw a
 * serialize error instead of returning markdown — pm-schema.ts is curated so
 * this should never actually fire (see PmSerializeError's doc comment), but
 * if it does, the safest thing is to make the failure loud rather than let
 * the buffer silently diverge from what the user sees. No retry button: the
 * failure is a shape the PM doc reached that the serializer can't express,
 * so re-running the same serialize would fail the same way. Note that
 * switchMode's null-bail (see that function) blocks EVERY exit from edit
 * mode while this is up, including the code-view route — so the only
 * recovery paths that actually work while the failure is live are undoing
 * the offending edit (restores autosave and clears the banner) or reloading
 * the document (which discards the uncaptured edit). Don't suggest switching
 * to code view here; it's structurally impossible until one of those two
 * things happens.
 */
function PmSerializeFailureBanner(): JSX.Element {
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="mt-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
      data-dm-pm-serialize-failed
    >
      <p>Your latest edit couldn&apos;t be captured for saving.</p>
      <p className="mt-1 text-xs text-red-700">
        Copy any unsaved text now. Undo your last edit to restore autosave, or reload this document
        (which will discard the uncaptured edit) to continue.
      </p>
    </div>
  );
}

function MarkerFailureBanner(props: {
  failure: ListFailure;
  onRetry: (() => void) | null;
  onReload: () => void;
  isNotFound: boolean;
  /** Issue #445: the reasoned sentence for a forbidden write, when there is one. */
  refusal?: string | null;
}): JSX.Element {
  const message =
    props.failure.kind === "envelope"
      ? (props.refusal ?? props.failure.envelope.message)
      : props.failure.kind === "malformed-response"
        ? "DraftMesh returned an unexpected response — your comment may not have been saved; reload to check."
        : "Can't reach DraftMesh right now.";
  const isUnreachable = props.failure.kind === "unreachable";
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="mt-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
    >
      <p>{message}</p>
      {/* Only transport errors (unreachable) get a retry affordance — a malformed
          response is a server-contract defect and retrying won't help. */}
      {isUnreachable && props.onRetry !== null ? (
        <button
          type="button"
          onClick={props.onRetry}
          className="mt-2 rounded bg-red-800 px-3 py-1 text-xs font-medium text-white hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-2"
        >
          Try again
        </button>
      ) : null}
      {/* 404 offers a reload so the user can rebase to the latest doc state.
          Malformed-response also offers reload since the comment state is uncertain. */}
      {props.isNotFound || props.failure.kind === "malformed-response" ? (
        <button
          type="button"
          onClick={props.onReload}
          className="ml-2 mt-2 rounded bg-red-800 px-3 py-1 text-xs font-medium text-white hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-2"
        >
          Reload
        </button>
      ) : null}
    </div>
  );
}

/**
 * Epic #406 Phase 0+1 helpers for the one-row header.
 *
 * `NO_MARKERS` is a single frozen empty array rather than a fresh `[]` per
 * render: the header derives its counts and sign-off state from it while a
 * document is still loading, and a new identity each render would defeat every
 * memo downstream of it.
 *
 * The two separators are ASCII NUL and SOH. They are what joins the command
 * set into the signature that decides whether the shell is re-registered, and
 * neither can occur in a command id or a label — so two different sets can
 * never collide on one signature.
 */
const NO_MARKERS: readonly Annotation[] = Object.freeze([]);

/**
 * The overflow's words for the export formats. Driven off `DOC_EXPORT_FORMATS`
 * so a format added there cannot silently vanish from the menu, but labelled
 * the way the board prints it — "Export to Word…", not "Word (.docx)": a menu
 * row is a sentence the reader is about to act on, and the file extension is
 * the download's business, not the decision's.
 */
const EXPORT_ROW_LABELS: Record<DocExportFormat, string> = {
  docx: "Export to Word…",
  pdf: "Export to PDF…",
};
const COMMAND_FIELD_SEP = "\u0000";
const COMMAND_RECORD_SEP = "\u0001";

/**
 * Issue #473: feedback for an image upload started from the Editing or Code
 * surface — a polite "Uploading…" line while any upload runs, and the failure
 * message (nothing was inserted) until dismissed or the next upload starts.
 */
function ImageUploadStatus(props: {
  inFlight: number;
  error: string | null;
  onDismiss: () => void;
}): JSX.Element | null {
  if (props.inFlight === 0 && props.error === null) return null;
  return (
    <div className="px-6 py-1 text-xs" data-dm-image-upload-status>
      {props.inFlight > 0 ? (
        <p role="status" aria-live="polite" className="text-zinc-500 italic">
          {props.inFlight === 1 ? "Uploading image…" : `Uploading ${props.inFlight} images…`}
        </p>
      ) : null}
      {props.error !== null ? (
        <p role="alert" className="flex items-start gap-2 text-red-700" data-dm-image-upload-error>
          <span>{props.error}</span>
          <button
            type="button"
            onClick={props.onDismiss}
            className="shrink-0 rounded px-1 text-zinc-600 underline hover:bg-zinc-100"
          >
            Dismiss
          </button>
        </p>
      ) : null}
    </div>
  );
}

/** One filter chip on the panel head (the board's `.fchip`): 24px, pill,
 *  `aria-pressed` because it is a toggle over the list beneath it — not a tab,
 *  which would imply each chip owns a different panel. */
function ThreadFilterChip(props: {
  filter: ThreadFilter;
  label: string;
  active: boolean;
  onPick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      data-dm-thread-filter={props.filter}
      aria-pressed={props.active}
      onClick={props.onPick}
      className={
        "inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full px-2.5 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 " +
        (props.active
          ? "bg-accent text-white"
          : "bg-zinc-200 text-zinc-600 hover:bg-zinc-300 hover:text-zinc-900")
      }
    >
      {props.label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// The non-loaded status arms of DocumentView's render switch
// ---------------------------------------------------------------------------

/**
 * The idle, loading, failed and binary arms of `DocumentView`'s render switch,
 * moved verbatim (#1407 Phase 3) into a hook-free component. It holds no
 * state, so the component boundary remounts nothing; the DOM is the same.
 */
export function DocumentStatusView({
  state,
  props,
  docReadStore,
}: {
  state: Exclude<DocReadState, { status: "loaded" }>;
  props: {
    currentPrincipal?: CurrentPrincipal | null;
    docGone?: boolean;
    movedDoc?: { ws: string; fromPath: string; toPath: string } | null;
    onOpenMovedDoc?: (ws: string, path: string) => void;
    onGoHome?: () => void;
    /** #1648: what the deleted-document page needs; absent keeps the gone state. */
    request?: DaemonRequest;
    docHistoryStore?: DocHistoryStore;
    verifiedAccount?: boolean;
    canReadDeleted?: boolean;
    canRestoreDeleted?: boolean;
    onDeletedDocRestored?: (ws: string, path: string) => void;
  };
  docReadStore: DocReadStore;
}): JSX.Element {
  switch (state.status) {
    case "idle":
      return (
        <div className="px-6 py-4">
          <div role="status" className="mt-4 px-6 py-10 text-center">
            <p className="text-sm text-zinc-500">No document open.</p>
          </div>
        </div>
      );

    case "loading":
      return (
        <div className="px-6 py-4">
          <div
            role="status"
            aria-live="polite"
            aria-busy="true"
            className="mt-4 px-6 py-10 text-center"
          >
            <p className="text-sm text-zinc-500">Opening document…</p>
          </div>
        </div>
      );

    case "failed": {
      const retainedKey = props.currentPrincipal ? editRecoveryKey(props.currentPrincipal.principalId, state.ws, state.path) : null;
      const retained = retainedKey && props.currentPrincipal ? readEditRecovery(retainedKey, props.currentPrincipal.principalId) : null;
      const downloadRetained = retained ? (
        <p role="status" className="mt-3 text-sm">Your unsaved edit is available to download.
          <button type="button" className="ml-2 underline" onClick={() => downloadRecovery(state.path, retained)}>Download unsaved edit</button>
        </p>
      ) : null;
      // Issue #602: `not_found` is its own state — the document is gone, not
      // broken. Every other failure (retryable or not) keeps the error view.
      if (props.docGone === true && isDocGoneFailure(state.failure)) {
        const moved = props.movedDoc ?? null;
        const movedTo =
          moved !== null && moved.ws === state.ws && moved.fromPath === state.path ? moved.toPath : null;
        const onOpenMovedDoc = props.onOpenMovedDoc;
        const gone = (
          <div className="px-6 py-4">
            <DocumentGoneView
              path={state.path}
              {...(props.onGoHome !== undefined ? { onGoHome: props.onGoHome } : {})}
              movedTo={movedTo}
              {...(movedTo !== null && onOpenMovedDoc !== undefined
                ? { onOpenMoved: () => onOpenMovedDoc(state.ws, movedTo) }
                : {})}
            />
            {downloadRetained}
          </div>
        );
        // Issue #1648: a DELETED document a caller may read gets its own page.
        // The gate makes no request unless the workspace listing offers this
        // caller deleted files, and falls back to the state above whenever
        // History names no delete.
        return (
          <DeletedDocumentGate
            key={`${state.ws}\u0000${state.path}`}
            ws={state.ws}
            path={state.path}
            {...(props.request !== undefined ? { request: props.request } : {})}
            {...(props.docHistoryStore !== undefined ? { docHistoryStore: props.docHistoryStore } : {})}
            canReadDeleted={props.canReadDeleted === true}
            canRestore={props.canRestoreDeleted === true}
            {...(props.onDeletedDocRestored !== undefined ? { onRestored: props.onDeletedDocRestored } : {})}
            retainedEdit={downloadRetained}
            verifiedAccount={props.verifiedAccount === true}
            fallback={gone}
          />
        );
      }
      return (
        <div className="px-6 py-4">
          <DocumentErrorView failure={state.failure} onRetry={() => void docReadStore.retry()} />
          {downloadRetained}
        </div>
      );
    }

    case "binary":
      // Minimal binary-document floor (issue #139 D7): the read envelope
      // carries metadata only — never mount CodeMirror, never show bytes.
      // The opaque-document viewer shell (#141) replaces this rendering with
      // per-format previews and a Download affordance over the ?raw=1 door.
      return (
        <div className="px-6 py-4">
          <div role="status" className="mt-4 px-6 py-10 text-center">
            <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
              {state.path.split("/").pop() ?? state.path}
            </p>
            <p className="mt-2 text-sm text-zinc-500">
              No preview for this file type yet ({state.byteSize.toLocaleString()} bytes).
            </p>
          </div>
        </div>
      );
  }
}

export {
  SaveFailureBanner,
  MarkerStaleBanner,
  PM_SERIALIZE_BLOCKED_REASON,
  unmappableSelectionNotice,
  pmAnchorFailureMessage,
  PmSerializeFailureBanner,
  MarkerFailureBanner,
  NO_MARKERS,
  EXPORT_ROW_LABELS,
  COMMAND_FIELD_SEP,
  COMMAND_RECORD_SEP,
  ImageUploadStatus,
  ThreadFilterChip,
};
