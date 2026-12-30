// Shared workspace/document screen pieces (WEB-002).
//
// Copy rules: sync state speaks sync/version vocabulary — never git, commit,
// branch, or merge. Sync-off is a calm, first-class state (zinc text pill,
// never red/amber, never role="alert"). Error views render the
// contracts-supplied envelope message verbatim and key the retry affordance
// off envelope.retryable — error UX is never re-derived client-side.

import type { JSX } from "react";
import type { SyncSessionState } from "@draftmesh/contracts";
import type { ListFailure } from "../workspaces/list-failure";
import { localDateKey } from "../workspaces/signoff-due-date";
import { IMPORT_WORKSPACE_LABEL } from "../workspaces/workspace-import";

export const RETRY_BUTTON_CLASSES =
  "mt-4 rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2";

/* --- Confirm/cancel pairs ---------------------------------------------------
   A confirm and its cancel sit side by side, so they must be the SAME box:
   same radius, same padding, same text size. Two ways that silently broke:

   1. A solid-fill confirm (`bg-red-600`, `bg-amber-700`, a disabled
      `bg-zinc-200`) next to a bordered cancel is 2px shorter and narrower —
      the same trap `.dm-btn-primary` already sidesteps with a transparent
      border (see styles.css). Solid confirms declare `border border-transparent`.

   2. `RETRY_BUTTON_CLASSES + " px-3 py-1.5"` does NOT resize the button.
      Tailwind emits utilities in ascending scale order, so `.px-3` lands
      BEFORE `.px-4` in the stylesheet and `px-4` wins the cascade regardless
      of string order (there is no tailwind-merge here). Every compact pair
      that tried that trick rendered a full-size confirm beside a compact
      cancel. Pick a whole constant below instead of patching padding on.

   Use the two members of one size together — mixing an `_SM` confirm with a
   default cancel just re-creates the mismatch. -------------------------------- */

/** Default pair: panel- and dialog-level actions. Geometry matches RETRY_BUTTON_CLASSES. */
export const CONFIRM_BUTTON_CLASSES =
  "rounded-lg dm-btn-primary px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2";
export const CANCEL_BUTTON_CLASSES =
  "rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2";

/** Compact pair: inline affordances inside a chip, a floating toolbar, or a text-xs row. */
export const CONFIRM_BUTTON_SM_CLASSES =
  "rounded-lg dm-btn-primary px-3 py-1.5 text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2";
export const CANCEL_BUTTON_SM_CLASSES =
  "rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2";

/**
 * Map a workspace's wire state to its user-facing text label. Sync-off wins
 * over any session state — it is the default, fully inert local mode.
 */
export function syncStateLabel(state: SyncSessionState, syncEnabled: boolean): string {
  if (!syncEnabled) return "Sync off";
  switch (state) {
    case "synced":
      // #1581: hosted-only, nothing syncs; the wire's "synced" means the
      // workspace is in the account.
      return "In your account";
    case "signing_in":
      return "Signing in…";
    case "local_only":
      return "Local only";
  }
}

/**
 * Per-workspace sync indicator: a text pill, never color alone. Only "Synced"
 * gets the emerald accent; every other state — including sync-off — stays calm
 * zinc. Sync-off is a normal state, so this never uses red/amber or an alert role.
 */
export function SyncStateBadge(props: { state: SyncSessionState; syncEnabled: boolean }): JSX.Element {
  const label = syncStateLabel(props.state, props.syncEnabled);
  const classes =
    props.syncEnabled && props.state === "synced"
      ? "bg-emerald-100 text-emerald-800"
      : "bg-zinc-100 text-zinc-700";
  return (
    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${classes}`}>{label}</span>
  );
}

/** Zero workspaces — onboarding, a success state, never an error. */
export function OnboardingEmptyState(props: {
  onCreateWorkspace?: () => void;
  onImportWorkspace?: () => void;
}): JSX.Element {
  return (
    <div role="status" className="mx-auto w-full max-w-[802px] rounded-2xl border border-[#dcdbd5] bg-white px-6 py-8 text-left text-[#2f3f4b] shadow-sm sm:px-10 sm:py-9">
      <h2 className="text-[26px] font-bold tracking-tight text-[#172632]">No workspaces in your list yet</h2>
      <p className="mt-2 text-[15px] leading-relaxed">Workspaces you create or are added to appear here. Create one to give your documents and decisions a home.</p>
      {props.onCreateWorkspace ? <button type="button" onClick={props.onCreateWorkspace} className="mt-6 rounded-lg dm-btn-primary px-4 py-2.5 text-sm font-semibold">Create a workspace</button> : null}
      {props.onImportWorkspace ? <button type="button" onClick={props.onImportWorkspace} className="ml-3 mt-6 rounded-lg border border-zinc-300 bg-white px-4 py-2.5 text-sm font-semibold text-zinc-800 hover:bg-zinc-50">{IMPORT_WORKSPACE_LABEL}</button> : null}
    </div>
  );
}

/**
 * Workspace with no documents — a success state, never the alert path, and an
 * invitation rather than an explanation (storage#90). The copy is deliberately
 * not folder-centric: on the cloud host there is no folder the user can open.
 *
 * `onNewDocument` is optional like `onCopyFolderLink` on the tree: omitted
 * means the caller may not create documents here, and the CTA is absent — never
 * rendered-and-disabled.
 */
export function NoDocumentsEmptyState(props: { onNewDocument?: () => void }): JSX.Element {
  return (
    <div role="status" className="px-4 py-10 text-center">
      <h2 className="text-sm font-semibold text-zinc-700">No documents yet</h2>
      {props.onNewDocument !== undefined ? (
        <button
          type="button"
          data-testid="empty-state-new-document"
          onClick={props.onNewDocument}
          className="mt-3 inline-flex items-center rounded-md dm-btn-primary px-3 py-1.5 text-[12px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
        >
          New document
        </button>
      ) : null}
      <p className="mt-3 text-[13px] text-zinc-500">
        Documents added another way — with another tool, or by an AI assistant — appear here too.
      </p>
    </div>
  );
}

export function DocsLoading(): JSX.Element {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="px-4 py-10 text-center">
      <p className="text-[13px] text-zinc-500">Loading documents…</p>
    </div>
  );
}

/**
 * Failed list fetch. An envelope failure renders the daemon's message and
 * offers retry only when the envelope says so; unreachable always offers retry;
 * malformed-response (daemon reached but bad body) shows a distinct message and
 * — because an unexpected response is plausibly transient — also offers retry.
 */
export function ListErrorView(props: { failure: ListFailure; onRetry: () => void }): JSX.Element {
  if (props.failure.kind === "envelope") {
    return (
      <div role="alert" className="px-6 py-10 text-center">
        {/* The contracts-supplied message — never re-derived. */}
        <p className="text-sm text-zinc-600">{props.failure.envelope.message}</p>
        {props.failure.envelope.retryable ? (
          <button type="button" onClick={props.onRetry} className={RETRY_BUTTON_CLASSES}>
            Try again
          </button>
        ) : null}
      </div>
    );
  }
  if (props.failure.kind === "malformed-response") {
    return (
      <div role="alert" className="px-6 py-10 text-center">
        <p className="text-sm text-zinc-600">DraftMesh returned an unexpected response.</p>
        <button type="button" onClick={props.onRetry} className={RETRY_BUTTON_CLASSES}>
          Try again
        </button>
      </div>
    );
  }
  return (
    <div role="alert" className="px-6 py-10 text-center">
      <p className="text-sm text-zinc-600">Can&apos;t reach DraftMesh right now.</p>
      <button type="button" onClick={props.onRetry} className={RETRY_BUTTON_CLASSES}>
        Try again
      </button>
    </div>
  );
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Render an ISO-8601 instant as `YYYY-MM-DD` in the VIEWER's local calendar —
 * the same local fields History's "Today 8:55 PM" reads (issue #1158). Slicing
 * the ISO string printed the UTC day, so an evening edit west of UTC showed
 * tomorrow's date. Locale-free (no Intl), so the shape is stable across hosts.
 * Text that does not parse keeps the old fallback: its first ten characters.
 * A date-only value (`2026-08-20`, e.g. a hand-written `.gdoc` modifiedTime)
 * is already a calendar day with no zone: `Date.parse` reads it as UTC
 * midnight, which west of UTC is the previous local day — so it is returned
 * as written.
 */
export function formatModifiedAt(iso: string): string {
  if (DATE_ONLY.test(iso)) return iso;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso.slice(0, 10) : localDateKey(ms);
}
