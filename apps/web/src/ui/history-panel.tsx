// History panel for WEB-005: version history list, inline two-step restore, paging.
//
// Architecture notes:
//
// "by whom" — VersionHistoryItem.principal carries the committing author name
// from the engine's VersionEntry.authorName. historyRowLabel and the row badge
// include it when non-empty. An empty string means the daemon is older than the
// principal-field addition; the row degrades gracefully (when + summary only).
//
// "how sure" (issue #207) — attribution/principalId ride alongside, derived by
// the engine from the commit author email. They are PER ROW because one
// document's history genuinely mixes kinds: a verified cloud account, a local
// self-asserted principal, a guest link, an agent, DraftMesh itself, and bare
// changes that arrived on disk with no identity at all. The panel-level
// advisory stays (it frames the mixture); the row says which one this is.
// Both fields are optional: an older daemon sends neither and rows render
// exactly as before.
//
// Preview — selecting a version GETs /v1/workspaces/{ws}/docs/{path}?versionId={versionId}
// (DENG-001 extension endpoint; versionId as query param avoids collision with
// documents under a `versions/` directory) and renders the returned content as a
// read-only format-aware overlay. Script source is always escaped literal text;
// prose keeps the existing ProseMarkdown rendering. The WEB-004 edit buffer is
// never touched.
// Preview fetch errors are shown inline; the main prose is unchanged while the
// fetch is in progress.
//
// Key invariants:
// - versionId values are NEVER rendered or placed in the DOM.
// - cursor values are NEVER rendered or placed in the DOM.
// - Restore is always non-destructive: prior versions, including the pre-restore
//   current, stay listed and are fully recoverable.
// - Restore is disabled while the edit buffer is dirty (never silently discards).
// - A failed rollback never corrupts or blanks the open document.
// - A restore that completes after a back-nav or doc-switch is guarded by
//   isRollbackCurrent(token) and never fires onRestored() on the wrong doc.
// - Git vocabulary (commit/sha/branch/oid/hash/HEAD/reset/revert/checkout/merge)
//   NEVER appears in user-facing strings.

import type { JSX } from "react";
import { Fragment, useState, useCallback, useMemo, useRef } from "react";
import type { VersionHistoryItem } from "@draftmesh/engine/history/version-history";
import type { DocHistoryStore, RestoreResult, RollbackToken } from "../workspaces/doc-history-store";
import { historyIsComplete, versionContentPath } from "../workspaces/doc-history-store";
import type { ListFailure } from "../workspaces/list-failure";
import { useDocHistory } from "../workspaces/use-doc-history";
import { ProseMarkdown } from "./markdown-view";
import { CANCEL_BUTTON_CLASSES, CONFIRM_BUTTON_CLASSES, RETRY_BUTTON_CLASSES } from "./workspace-screens";
import type { DaemonRequest } from "../connection/connection-store";
import { AuthorKindBadge } from "./author-label";
import { AttributionAdvisory } from "./identity-affordance";
import { docFormatForPath, isGuestPrincipalId, supportsMarkers, type DocFormat } from "@draftmesh/contracts";
import { stripMarkers } from "@draftmesh/engine/docs/strip-markers";
import type { HistoryRow } from "../workspaces/history-rows";
import {
  documentLifeLabel,
  filterHistoryRows,
  groupHistoryRows,
  historyActorLine,
  historyHasDecision,
  historyHasTextSplit,
  historySubjectText,
  purgedRowLine,
  type HistoryFilter,
} from "../workspaces/history-rows";
import { formatShortDate } from "./relative-time";
import { guestBadgeText, historyProvenance, UNATTRIBUTED } from "./provenance";
import type { Provenance } from "./provenance";
import { CopyIdButton } from "./copy-id-button";
import { approvalVersionOrdinal } from "../workspaces/approval-version-ordinal";
import { versionNumberLabel } from "@draftmesh/engine/history/text-ordinal";
import { VersionCompareDialog } from "./version-compare";
import { ClockIcon } from "./icons";
import { CheckIcon } from "./doc-header-icons";
import { formatWhenZoned } from "@draftmesh/engine/history/labels";

// ---------------------------------------------------------------------------
// Pure label helper (testable in isolation)
// ---------------------------------------------------------------------------

/**
 * Decision copy for an approval-classified version row (issue #45 T2).
 * A decision must not read like an edit — this replaces the diff summary.
 */
export function decisionRowLabel(decision: "approved" | "changes_requested"): string {
  return decision === "approved"
    ? "Approved this version"
    : "Requested changes on this version";
}

/**
 * Render current-host timestamps in the browser's zone; older hosts fall back.
 * A time of day names its zone (#740 D12, `formatWhenZoned`).
 */
export function historyWhenLabel(item: VersionHistoryItem, now = Date.now()): string {
  if (item.createdAt === undefined) return item.when;
  const timestampMs = Date.parse(item.createdAt);
  return Number.isFinite(timestampMs) ? formatWhenZoned(timestampMs, now) : item.when;
}

/**
 * The row's one-line summary: the decision when the daemon classified this
 * version as an approval, else the diff-derived `whatChanged`. An older daemon
 * that sends no classification degrades to today's generic summary.
 */
function rowSummary(item: VersionHistoryItem): string {
  if (item.kind === "approval" && item.decision !== undefined) return decisionRowLabel(item.decision);
  // Issue #1648: "Deleted this document", beside the row's "by <name>", for
  // the host's classified delete row only; every other label is unchanged.
  const life = documentLifeLabel(item);
  return life === null ? item.whatChanged : life.charAt(0).toUpperCase() + life.slice(1);
}

/**
 * Copy for the disk-capture sentinel (issue #207 A). A capture is DraftMesh
 * noticing new bytes on disk; no identity claimed it, so the row names the
 * event rather than a person. Never "Unknown" — see author-label.ts.
 */
export const DISK_ATTRIBUTION_TEXT = "Changed on disk · unattributed";

/** The list's end when the store reports a history window (older versions withheld). */
export const HISTORY_WINDOW_END_COPY = "Older versions aren't shown here.";

/**
 * The row's "by whom" line (issue #207).
 *  - a "disk" row names the event, not the sentinel's author name;
 *  - every other row keeps today's `by <name>`;
 *  - an empty principal (older daemon) still renders nothing.
 */
export function historyAuthorText(item: VersionHistoryItem): string | null {
  if (item.attribution === "disk" || historyProvenance(item, false).deviceClaim === "disk") {
    return DISK_ATTRIBUTION_TEXT;
  }
  if (!item.principal && !hasRecordedActor(item)) return null;
  // The shared provenance subject (issue #765) so the row reads identically to
  // the chip author on the same actor, plus "on behalf of" where evidenced.
  return `by ${historySubjectText(item)}`;
}

/** True when the host reported a marker-stamp actor for this version (#765 §4.2). */
function hasRecordedActor(item: VersionHistoryItem): boolean {
  return (item as { actor?: unknown }).actor !== undefined;
}

/**
 * The per-row assurance hint (issue #207 C) — the panel-level advisory says
 * the history is mixed; this says which kind THIS row is.
 *
 * "account" claims verification, so it is gated on `verifiedAccount` — true
 * only on the cloud host, where a per-request WorkOS session actually verified
 * the writer (issue #42 / ADR-007 §4). A signed-in LOCAL daemon is an unsigned
 * overlay over a self-asserted principal; it must stay silent rather than
 * borrow the word "verified".
 *
 * "guest" adds nothing: its badge ("Guest · unverified") already carries it.
 * "agent" adds nothing on a verifying host, but reads "self-asserted" on one
 * that cannot verify (issue #765, fixture L1) — a local agent name is a claim.
 * "disk" is already said by historyAuthorText.
 */
export function historyAssuranceHint(
  item: VersionHistoryItem,
  verifiedAccount: boolean
): string | null {
  // One formatter (issue #765, spec §4.4). An agent row on a host that cannot
  // verify (local) now says "self-asserted"; a recorded marker-stamp actor is
  // always a claim in the file, so it says "self-asserted" too.
  return historyProvenance(item, verifiedAccount).assurance ?? null;
}

/**
 * Accessible row label for a version row. Includes when, by-whom (when
 * non-empty), the same attribution words the row renders visually, and the
 * summary. Current version is prefixed so screen readers can distinguish it
 * programmatically without relying on color alone.
 *
 * The badge's own aria-label is unreachable inside this button's label, so the
 * guest/agent wording is spoken here or not at all.
 *
 * The VISUAL row was rebuilt for the inspector's History tab (epic #406) into
 * an actor-led sentence over a "when · vN · Current" kicker; this label is
 * deliberately NOT rewritten into that sentence. It already speaks every fact
 * the new row shows (when, who, what changed, whether it is current) and it
 * speaks them in the order a screen-reader user scans a list — the one fact the
 * rebuild added is the version ordinal, which is appended here when the history
 * is complete enough to know it. `ordinal` is OMITTED, never guessed: see
 * `approvalVersionOrdinal`. A version that only wrote annotations is spoken
 * as "on version N", the text it sits on (#740 D4).
 */
export function historyRowLabel(
  item: VersionHistoryItem,
  isCurrent: boolean,
  verifiedAccount = false,
  ordinal?: number | null
): string {
  const parts: string[] = [];
  if (isCurrent) parts.push("Current version");
  parts.push(historyWhenLabel(item));
  const prov = historyProvenance(item, verifiedAccount);
  if (item.attribution === "disk" || prov.deviceClaim === "disk") {
    // Split on the visual separator so a screen reader speaks words, not "·".
    parts.push("Changed on disk", "unattributed");
  } else if (prov.copyId !== undefined && prov.subject === UNATTRIBUTED) {
    // Missing name, id recorded (spec §4.4): "Unattributed, recorded id <id>".
    parts.push(`${UNATTRIBUTED}, recorded id ${prov.copyId}`);
  } else if (item.principal || hasRecordedActor(item)) {
    parts.push(`by ${prov.subject}`);
  }
  if (prov.subjectKind === "guest") {
    parts.push(guestBadgeText(prov).ariaLabel);
  } else if (prov.subjectKind === "agent") {
    parts.push("agent");
  }
  if (prov.onBehalfOf !== undefined) parts.push(`on behalf of ${prov.onBehalfOf.name}`);
  if (prov.via !== undefined) {
    // The recorded actor is a claim in the file; the account that added the
    // bytes is the verified fact (spec §4.4, §5.9).
    if (prov.deviceClaim !== undefined) {
      parts.push(
        prov.deviceClaim === "agent"
          ? "name reported by the pushing device"
          : "unattributed change reported by the pushing device"
      );
      if (prov.recordedOnDevice === true) parts.push("recorded on a device");
      parts.push(`via ${prov.via}'s account`);
    } else if (prov.recordedOnDevice === true) {
      parts.push("recorded on a device", `via ${prov.via}'s account`);
    } else {
      parts.push(
        prov.subjectKind === "none"
          ? `added through ${prov.via}'s account`
          : `self-asserted name in the file, added through ${prov.via}'s account`
      );
    }
  } else if (prov.assurance !== undefined) {
    parts.push(prov.assurance);
  }
  parts.push(rowSummary(item));
  if (ordinal !== null && ordinal !== undefined) {
    parts.push(isAnnotationRow(item) ? `on version ${ordinal}` : `version ${ordinal}`);
  }
  return parts.join(", ");
}

/**
 * An annotation-only version: a comment, a reply, a sign-off or another
 * marker-only write. It makes no text version of its own, so its row reads
 * "on vN" (#740 D4). Only the host's literal `textChange: false` says so; a
 * row is never numbered without that flag (`approvalVersionOrdinal`).
 */
function isAnnotationRow(item: VersionHistoryItem): boolean {
  return item.textChange === false;
}

/** A row's number as History prints it: "v3", or "on v3" for an annotation. */
export function historyVersionLabel(item: VersionHistoryItem, ordinal: number): string {
  return versionNumberLabel(ordinal, !isAnnotationRow(item));
}

// ---------------------------------------------------------------------------
// Row chrome (epic #406 Phase 2 — the inspector's History tab)
// ---------------------------------------------------------------------------

/**
 * The 18px round mark that leads every row: a green check for a decision, a
 * zinc clock for everything else.
 *
 * Decorative — `aria-hidden` on the icons themselves, and the row button's
 * `aria-label` already says "Approved this version". Colour alone never carries
 * the distinction.
 */
function RowMark(props: { kind: "decision" | "event"; children?: JSX.Element }): JSX.Element {
  return (
    <span
      aria-hidden="true"
      data-dm-history-mark={props.kind}
      className={[
        "mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full",
        props.kind === "decision"
          ? "bg-emerald-50 text-emerald-700"
          : "bg-zinc-100 text-zinc-500",
      ].join(" ")}
    >
      {props.children ?? null}
    </span>
  );
}

/** A caret for the sync-group disclosure. 16px, stroke 1.5, never an emoji. */
function ChevronIcon(props: { open: boolean }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      viewBox="0 0 24 24"
      strokeWidth={1.5}
      stroke="currentColor"
      className="h-3.5 w-3.5"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d={props.open ? "m6 9 6 6 6-6" : "m9 6 6 6-6 6"}
      />
    </svg>
  );
}

/**
 * The row's second line: "<when> · vN · Current", plus the per-row attribution
 * marks (issue #207) that used to have a line of their own.
 *
 * Current hosts supply `createdAt`, which is rendered in the browser's zone.
 * Older hosts supply only `when`; that server-rendered label remains the
 * compatibility fallback.
 */
function RowKicker(props: {
  item: VersionHistoryItem;
  ordinal: number | null | undefined;
  isCurrent: boolean;
  isSelected: boolean;
  verifiedAccount: boolean;
  showBadge: boolean;
}): JSX.Element {
  const { item, ordinal, isCurrent, isSelected, verifiedAccount, showBadge } = props;
  const prov = historyProvenance(item, verifiedAccount);
  const assuranceHint = prov.assurance ?? null;
  const badge = kickerBadge(item, prov, showBadge);
  const sep = <span aria-hidden="true">·</span>;
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-1 text-[11.5px] leading-[1.4] text-zinc-500">
      <span>{historyWhenLabel(item)}</span>
      {ordinal !== null && ordinal !== undefined ? (
        <>
          {sep}
          <span data-dm-history-ordinal={ordinal}>{historyVersionLabel(item, ordinal)}</span>
        </>
      ) : null}
      {isCurrent ? (
        <>
          {sep}
          <span>Current</span>
        </>
      ) : isSelected ? (
        <>
          {sep}
          <span>Previewing</span>
        </>
      ) : null}
      {badge}
      {assuranceHint !== null ? (
        <span data-dm-history-attribution={item.attribution} className="text-zinc-400">
          · {assuranceHint}
        </span>
      ) : null}
      {prov.via !== undefined ? (
        // Never truncated, at any width (spec §5.9, fixture F): the verified
        // account that added the bytes stays on the row beside the claim.
        <span data-dm-history-via className="whitespace-normal break-words text-zinc-500">
          · via {prov.via}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The kicker's kind badge. A recorded marker-stamp actor (issue #765) badges
 * by the STAMP's kind — the committer's would credit the wrong party — and an
 * unattributed stamp gets none (muted, spec §4.4). Otherwise today's rule.
 */
function kickerBadge(item: VersionHistoryItem, prov: Provenance, showBadge: boolean): JSX.Element | null {
  const actor = (item as {
    actor?: { principalId?: string; principalKind?: VersionHistoryItem["principalKind"] };
  }).actor;
  if (actor !== undefined) {
    if (prov.subjectKind === "none") return null;
    return <AuthorKindBadge principalId={actor.principalId} principalKind={actor.principalKind} />;
  }
  return showBadge ? (
    <AuthorKindBadge principalId={item.principalId} principalKind={item.principalKind} />
  ) : null;
}

// ---------------------------------------------------------------------------
// VersionRow
// ---------------------------------------------------------------------------

/**
 * #741 D14: the row link that compares a version with the one before it.
 * Same omission rule as every ordinal here: no number, never a guess.
 */
export function whatChangedLabel(ordinal: number | null | undefined): string {
  return ordinal === null || ordinal === undefined ? "What changed in this version" : `What changed in v${ordinal}`;
}

/** The note a History compare shows when the two versions' TEXT is equal. */
export const HISTORY_SAME_TEXT_NOTE = "The text is the same. This version changed comments or sign-offs only.";

/** The scope line every History compare carries, so the reader knows what is left out. */
export const HISTORY_TEXT_ONLY_NOTE = "Comments and sign-offs are left out; only the text is compared.";

export interface VersionRowProps {
  item: VersionHistoryItem;
  isCurrent: boolean;
  isSelected: boolean;
  armed: boolean;
  dirty: boolean;
  canRestore: boolean;
  onSelect: () => void;
  onArm: () => void;
  onCancelArm: () => void;
  onConfirmRestore: () => void;
  restoring: boolean;
  /**
   * True only where attribution is genuinely VERIFIED (the cloud host) — see
   * HistoryPanel's prop of the same name. Gates the per-row "verified account"
   * hint; defaults false so an un-wired caller never over-claims.
   */
  verifiedAccount?: boolean;
  /**
   * The version's text-version number (#740 D1), for the "· vN" clause, or
   * "· on vN" on an annotation row. null or undefined prints no version
   * number at all — an ordinal is unknowable until the whole history is
   * loaded and is never guessed (epic #406).
   */
  ordinal?: number | null;
  /**
   * Opens the compare dialog for this row. Absent ⇒ the "Compare with current"
   * link is not offered (the host has no current content to compare against).
   */
  onCompare?: (() => void) | undefined;
  /**
   * #741 D14: opens **What changed in vN** — this version against the one
   * before it. Absent ⇒ no link (the oldest version, or its predecessor is not
   * loaded yet). Offered on the current row too: "what did the latest save
   * change" is the question most often asked of it.
   */
  onWhatChanged?: (() => void) | undefined;
  /** Sits this row inside an expanded sync group. */
  indented?: boolean;
  /**
   * Issue #1185 D6: whether the READER may restore at all (their ceiling is
   * `edit`). False ⇒ a selected earlier row offers only "Compare with current"
   * (and Copy id): no "Restore…", no "Save your edits first" line, no confirm.
   * Distinct from `canRestore`, which is about the ROW (the current version
   * has nothing to restore). Defaults true so existing callers are unchanged.
   */
  restoreAllowed?: boolean;
}

/**
 * The inline "Compare with current" / "Restore…" links under a selected row.
 *
 * ONLY "Restore…" carries an `aria-label`, and that is load-bearing in two
 * directions. It keeps the control's accessible name "Restore version", which
 * is what every existing caller's test asks for while the visible ellipsis
 * promises the confirm step — AND it keeps "Compare with current" out of the
 * `document-view-history` helper that enumerates version rows by "every button
 * in the list that has an aria-label". Do not add one to Compare.
 */
const ROW_LINK_CLASSES =
  "rounded text-[12px] font-semibold text-blue-700 hover:text-blue-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500";

type SuggestionDecision = NonNullable<VersionHistoryItem["suggestionDecision"]>;

/**
 * #1171: a rejected suggestion's wording and the decider's reason, under its
 * History row. The marker left the file with the reject, so this is where the
 * wording survives (derived by the host from the parent version) — and the
 * reason is what the suggester reads back. A SIBLING of the row button, never
 * inside it: the button's accessible name stays the row's one sentence.
 *
 * React text only (no innerHTML, no markdown): the wording is document bytes
 * and the reason is free text. `break-words` keeps a long unbroken token from
 * pushing the panel sideways at any width.
 */
function RejectedSuggestionBlock(props: { decision: SuggestionDecision }): JSX.Element | null {
  const { decision } = props;
  const suggestion = decision.suggestion;
  const reason = typeof decision.reason === "string" && decision.reason.trim() !== "" ? decision.reason : null;
  if (suggestion === undefined && reason === null) return null;

  let wording: JSX.Element | null = null;
  if (suggestion !== undefined) {
    const del = (text: string): JSX.Element => <del className="text-red-700">{text}</del>;
    const ins = (text: string): JSX.Element => <ins className="text-emerald-700 no-underline">{text}</ins>;
    const replacement = suggestion.replacement ?? "";
    const body =
      suggestion.op === "insert" ? (
        <>
          {"Would have added "}
          {ins(replacement)}
        </>
      ) : suggestion.op === "delete" ? (
        <>
          {"Would have removed "}
          {del(suggestion.quote)}
        </>
      ) : (
        <>
          {del(suggestion.quote)}
          {" → "}
          {ins(replacement)}
        </>
      );
    wording = (
      <p data-dm-history-rejected-wording className="line-clamp-3 break-words">
        {body}
        {suggestion.truncated === true ? " (shortened)" : null}
      </p>
    );
  }

  return (
    <div
      data-dm-history-rejected-suggestion
      className="min-w-0 px-2 pb-[9px] pl-[35px] text-xs leading-[1.4] text-zinc-600"
    >
      {wording}
      {reason !== null ? (
        <p data-dm-history-reject-reason className={"break-words" + (wording !== null ? " mt-1" : "")}>
          {"Reason: "}
          {reason}
        </p>
      ) : null}
    </div>
  );
}

export function VersionRow(props: VersionRowProps): JSX.Element {
  const {
    item,
    isCurrent,
    isSelected,
    armed,
    dirty,
    canRestore,
    onSelect,
    onArm,
    onCancelArm,
    onConfirmRestore,
    restoring,
    verifiedAccount = false,
    ordinal = null,
    onCompare,
    onWhatChanged,
    indented = false,
    restoreAllowed = true,
  } = props;
  // A non-editor still gets Compare on an earlier row; with nothing to
  // compare against either, the row shows no action block at all.
  const showRowActions = canRestore && (restoreAllowed || onCompare !== undefined);
  // #741 D14: read-only, so it rides along wherever the row's links show, and
  // on the current row (which has no restore block) on its own.
  const whatChangedLink =
    onWhatChanged !== undefined ? (
      <button type="button" onClick={onWhatChanged} className={ROW_LINK_CLASSES}>
        {whatChangedLabel(isAnnotationRow(item) ? null : ordinal)}
      </button>
    ) : null;

  const label = historyRowLabel(item, isCurrent, verifiedAccount, ordinal);
  const isDecision = item.kind === "approval" && item.decision !== undefined;
  // Badge whenever the row carries a derivable kind OR a guest id — the guest
  // treatment is keyed on the `gl_` id alone (ADR-008 §7), and before #207 the
  // id never reached this component, so a guest was the ONLY row that badged
  // (as a plain "Human", from the @draftmesh.local kind) while a verified cloud
  // account got nothing at all. A legacy/real-email row still has neither and
  // still renders name-only — a false human badge is worse than no badge.
  const showBadge = item.principalKind !== undefined || isGuestPrincipalId(item.principalId);

  // The row's one sentence. A disk capture keeps `historyAuthorText`'s wording
  // rather than the actor line's, because "Changed on disk" alone drops the
  // "unattributed" half — and that half is the whole point of the sentinel.
  const prov = historyProvenance(item, verifiedAccount);
  const actorLine =
    item.attribution === "disk" || prov.deviceClaim === "disk" ? DISK_ATTRIBUTION_TEXT : historyActorLine(item);
  // The actor's NAME is bold and the verb is not (the board's `.t1 b`). Derived
  // by prefix rather than by re-deriving the sentence: `historyActorLine` owns
  // the vocabulary, and a row whose sentence names an event rather than a
  // person ("Changed on disk", "DraftMesh Sync pulled remote changes") simply
  // has no bold span.
  const who = historySubjectText(item);
  const boldName =
    item.attribution !== "disk" && prov.deviceClaim !== "disk" && who !== "" && actorLine.startsWith(who) && !isSyncSentence(actorLine);
  // Copy ID only in the fallback state (name missing, id recorded) and only in
  // the selected row's link line (spec §4.4).
  const copyId = isSelected ? prov.copyId : undefined;

  return (
    <li
      className={[
        "[content-visibility:auto]",
        "rounded-lg border",
        indented ? "ml-[26px]" : "",
        isSelected ? "border-blue-200 bg-blue-50" : "border-transparent hover:bg-zinc-50",
      ].join(" ")}
    >
      {/* Row select button — full row is keyboard-reachable */}
      <button
        type="button"
        className="flex w-full items-start gap-[9px] rounded-lg px-2 py-[9px] text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
        aria-label={label}
        aria-current={isSelected ? "true" : undefined}
        onClick={onSelect}
      >
        <RowMark kind={isDecision ? "decision" : "event"}>
          {isDecision ? <CheckIcon className="h-3 w-3" /> : <ClockIcon className="h-3 w-3" />}
        </RowMark>
        <span className="min-w-0 flex-1">
          <span
            data-dm-history-actor
            {...(isDecision ? { "data-dm-history-decision": item.decision } : {})}
            className="block text-[12.5px] leading-[1.4] text-zinc-700"
          >
            {boldName ? (
              <>
                {prov.onBehalfOf !== undefined ? (
                  // "**Claude** on behalf of **Sasha Harper** suggested an edit"
                  <>
                    <b className="font-semibold text-zinc-900">{prov.subject}</b>
                    {" on behalf of "}
                    <b className="font-semibold text-zinc-900">{prov.onBehalfOf.name}</b>
                  </>
                ) : prov.subjectKind === "none" && prov.subject === UNATTRIBUTED ? (
                  // Muted, no avatar, no badge (spec §4.4).
                  <span data-dm-history-unattributed className="text-zinc-500">{who}</span>
                ) : (
                  <b className="font-semibold text-zinc-900">{who}</b>
                )}
                {actorLine.slice(who.length)}
              </>
            ) : (
              actorLine
            )}
          </span>
          <RowKicker
            item={item}
            ordinal={ordinal}
            isCurrent={isCurrent}
            isSelected={isSelected}
            verifiedAccount={verifiedAccount}
            showBadge={showBadge}
          />
        </span>
      </button>

      {/* #1171: a rejected suggestion keeps its wording (and the reason) here.
          Accept rows and items without the field render exactly as before. */}
      {item.suggestionDecision?.action === "reject" ? (
        <RejectedSuggestionBlock decision={item.suggestionDecision} />
      ) : null}

      {/* Compare / What changed / restore — only when selected. The current
          version has nothing to restore or compare with itself, but it still
          offers What changed (#741 D14). */}
      {isSelected && (showRowActions || whatChangedLink !== null || copyId !== undefined) ? (
        <div className="px-2 pb-[9px] pl-[35px]">
          {!showRowActions ? (
            whatChangedLink !== null ? <div className="flex flex-wrap gap-[10px]">{whatChangedLink}</div> : null
          ) : !restoreAllowed ? (
            // #1185 D6: a reader who cannot edit compares, never restores.
            <div className="flex flex-wrap gap-[10px]">
              {onCompare !== undefined ? (
                <button type="button" onClick={onCompare} className={ROW_LINK_CLASSES}>
                  Compare with current
                </button>
              ) : null}
              {whatChangedLink}
            </div>
          ) : restoring ? (
            <p role="status" aria-live="polite" className="text-sm text-zinc-600">
              Restoring…
            </p>
          ) : dirty ? (
            // Locked dirty-disable copy — Restore disabled while unsaved edits exist
            <>
              <p
                role="status"
                aria-live="polite"
                className="text-sm text-zinc-500"
                aria-disabled="true"
              >
                Save your edits first to restore a version
              </p>
              {whatChangedLink !== null ? <div className="mt-1.5 flex flex-wrap gap-[10px]">{whatChangedLink}</div> : null}
            </>
          ) : armed ? (
            // Second step: confirm with the locked copy
            <div>
              <p className="mb-3 text-sm text-zinc-700">
                Restore this version? It becomes the new current — nothing is erased.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={onCancelArm}
                  className={CANCEL_BUTTON_CLASSES}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={onConfirmRestore}
                  className={CONFIRM_BUTTON_CLASSES}
                >
                  Restore version
                </button>
              </div>
            </div>
          ) : (
            // First step: the board's two inline links. "Restore…" keeps the
            // accessible name "Restore version" — the ellipsis promises the
            // confirm step, but the name a screen reader (and every existing
            // caller's test) reads for this control has not changed.
            <div className="flex flex-wrap gap-[10px]">
              {onCompare !== undefined ? (
                <button type="button" onClick={onCompare} className={ROW_LINK_CLASSES}>
                  Compare with current
                </button>
              ) : null}
              {whatChangedLink}
              <button
                type="button"
                onClick={onArm}
                aria-label="Restore version"
                className={ROW_LINK_CLASSES}
              >
                Restore…
              </button>
            </div>
          )}
          {copyId !== undefined ? (
            <div className={showRowActions || whatChangedLink !== null ? "mt-1.5" : undefined}>
              <CopyIdButton id={copyId} />
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** The sync sentence names the event, not a person — so it is never bolded. */
function isSyncSentence(line: string): boolean {
  return line === "DraftMesh Sync pulled remote changes";
}

// ---------------------------------------------------------------------------
// SyncGroupToggle
// ---------------------------------------------------------------------------

/**
 * The collapsed stand-in for a run of consecutive sync versions.
 *
 * On a synced workspace every pull writes a version, so the two rows a person
 * came for — who edited, who signed off — end up buried in a wall of "DraftMesh
 * Sync pulled remote changes". The run collapses to one row that still SAYS how
 * many and over what span, and expands in place: nothing is hidden, it is
 * folded. `groupHistoryRows` decides what a run is; this only draws it.
 *
 * The span reads newest-first ("4h – Sep 12"), matching the list's own order.
 */
function SyncGroupToggle(props: {
  items: readonly VersionHistoryItem[];
  /** Ordinals of the newest and oldest member; null ⇒ the range is omitted. */
  newestOrdinal: number | null;
  oldestOrdinal: number | null;
  open: boolean;
  onToggle: () => void;
}): JSX.Element {
  const { items, newestOrdinal, oldestOrdinal, open, onToggle } = props;
  const newest = items[0];
  const oldest = items[items.length - 1];
  const parts: string[] = [];
  if (newest !== undefined && oldest !== undefined) {
    const newestWhen = historyWhenLabel(newest);
    const oldestWhen = historyWhenLabel(oldest);
    parts.push(newestWhen === oldestWhen ? newestWhen : `${newestWhen} – ${oldestWhen}`);
  }
  if (newestOrdinal !== null && oldestOrdinal !== null) {
    // #740 D4: the range over the members' text versions; a run that only
    // annotated one text reads "on vN".
    parts.push(
      newestOrdinal === oldestOrdinal
        ? versionNumberLabel(newestOrdinal, !items.every(isAnnotationRow))
        : `v${newestOrdinal}–v${oldestOrdinal}`
    );
  }
  parts.push(open ? "Collapse" : "Expand");

  return (
    <li className="[content-visibility:auto] rounded-lg border border-transparent hover:bg-zinc-50">
      <button
        type="button"
        data-dm-history-sync-group={items.length}
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-start gap-[9px] rounded-lg px-2 py-[9px] text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
      >
        <RowMark kind="event">
          <ChevronIcon open={open} />
        </RowMark>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] leading-[1.4] text-zinc-700">
            {`${items.length} sync updates`}
          </span>
          <span className="mt-0.5 block text-[11.5px] leading-[1.4] text-zinc-500">
            {parts.join(" · ")}
          </span>
        </span>
      </button>
    </li>
  );
}

/** One member of an expanded sync group — informational, never selectable. */
function SyncMemberRow(props: {
  item: VersionHistoryItem;
  ordinal: number | null;
}): JSX.Element {
  const { item, ordinal } = props;
  return (
    <li className="ml-[26px] rounded-lg px-2 py-[7px]">
      <span className="block text-[12.5px] leading-[1.4] text-zinc-600">
        {historyActorLine(item)}
      </span>
      <span className="mt-0.5 block text-[11.5px] leading-[1.4] text-zinc-500">
        {ordinal === null ? historyWhenLabel(item) : `${historyWhenLabel(item)} · ${historyVersionLabel(item, ordinal)}`}
      </span>
    </li>
  );
}

/** Collapsed stand-in for one bounded session of ordinary human prose edits. */
function EditGroupToggle(props: {
  items: readonly VersionHistoryItem[];
  isCurrent: boolean;
  verifiedAccount: boolean;
  open: boolean;
  onToggle: () => void;
}): JSX.Element {
  const { items, isCurrent, verifiedAccount, open, onToggle } = props;
  const newest = items[0];
  const oldest = items[items.length - 1];
  const actor = newest === undefined ? UNATTRIBUTED : historySubjectText(newest);
  const showBadge =
    newest !== undefined &&
    (newest.principalKind !== undefined || isGuestPrincipalId(newest.principalId));
  const assuranceHint =
    newest === undefined ? null : historyAssuranceHint(newest, verifiedAccount);
  const parts: string[] = [];
  if (newest !== undefined && oldest !== undefined) {
    const newestWhen = historyWhenLabel(newest);
    const oldestWhen = historyWhenLabel(oldest);
    parts.push(newestWhen === oldestWhen ? newestWhen : `${newestWhen} – ${oldestWhen}`);
  }
  if (isCurrent) parts.push("Current");
  parts.push(open ? "Collapse" : "Expand");

  return (
    <li className="[content-visibility:auto] rounded-lg border border-transparent hover:bg-zinc-50">
      <button
        type="button"
        data-dm-history-edit-group={items.length}
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-start gap-[9px] rounded-lg px-2 py-[9px] text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
      >
        <RowMark kind="event">
          <ChevronIcon open={open} />
        </RowMark>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] leading-[1.4] text-zinc-700">
            <b>{actor}</b>{` made ${items.length} edits`}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-1 text-[11.5px] leading-[1.4] text-zinc-500">
            <span>{parts.join(" · ")}</span>
            {showBadge && newest !== undefined ? (
              <AuthorKindBadge
                principalId={newest.principalId}
                principalKind={newest.principalKind}
              />
            ) : null}
            {assuranceHint !== null ? (
              <span data-dm-history-attribution={newest?.attribution} className="text-zinc-400">
                · {assuranceHint}
              </span>
            ) : null}
          </span>
        </span>
      </button>
    </li>
  );
}

// ---------------------------------------------------------------------------
// HistoryPanel
// ---------------------------------------------------------------------------

/**
 * A History comparison over the TEXT (#741 D14). Both sides go through the
 * hasher's own `stripMarkers` — the rule `contentHash` applies — so a comment,
 * a reply or a sign-off is never shown as an edit, and "the text is the same"
 * here means exactly what "the sign-off still covers it" means. A format with
 * no markers (JSON and other data files) is literal source, as its hash is,
 * and is compared as it stands.
 */
function HistoryCompare(props: {
  older: string;
  newer: string;
  textOnly: boolean;
  ordinal: number | null;
  title?: string;
  columnLabel?: string;
  currentLabel?: string;
  onClose: () => void;
  onRestore?: (() => void) | undefined;
}): JSX.Element {
  const { textOnly } = props;
  const older = useMemo(() => (textOnly ? stripMarkers(props.older) : props.older), [textOnly, props.older]);
  const newer = useMemo(() => (textOnly ? stripMarkers(props.newer) : props.newer), [textOnly, props.newer]);
  return (
    <VersionCompareDialog
      versionContent={older}
      currentContent={newer}
      ordinal={props.ordinal}
      onClose={props.onClose}
      onRestore={props.onRestore}
      title={props.title}
      columnLabel={props.columnLabel}
      currentLabel={props.currentLabel}
      status={
        textOnly ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span data-dm-history-compare-scope>{HISTORY_TEXT_ONLY_NOTE}</span>
            {older === newer ? (
              <span role="status" data-dm-history-compare-same className="font-medium text-zinc-800">
                {HISTORY_SAME_TEXT_NOTE}
              </span>
            ) : null}
          </span>
        ) : undefined
      }
    />
  );
}

/** One open **What changed in vN**: the version and the one before it, both fetched. */
interface WhatChangedPair {
  versionId: string;
  newer: string;
  older: string;
  ordinal: number | null;
  olderOrdinal: number | null;
}

export function HistoryPanel(props: {
  docHistoryStore: DocHistoryStore;
  ws: string;
  path: string;
  dirty: boolean;
  request: DaemonRequest;
  onRestored: () => void;
  /** Called with the selected version's content when a row is selected, null on deselect. */
  onPreviewContent: (content: string | null) => void;
  /**
   * Issue #42 (Option C): true only when attribution is genuinely VERIFIED —
   * the cloud host (per-request WorkOS session). NOT merely "signed into an
   * account": a signed-in local host is an unsigned overlay over the
   * self-asserted local principal, so it keeps the honest self-asserted line.
   * Selects the tier-aware advisory copy. Defaults to false — the honest line —
   * so an un-wired caller never over-claims verification.
   */
  verifiedAccount?: boolean;
  /**
   * The document as it stands now, for the compare dialog's right-hand column
   * (epic #406 Phase 2). OPTIONAL, and absence is honest rather than degraded:
   * without it there is nothing to compare against, so the row offers no
   * "Compare with current" link at all rather than a dialog that would have to
   * invent the other side. The inspector passes the loaded content; the older
   * standalone panel mount does not.
   */
  currentContent?: string;
  /**
   * Issue #1185 D6: whether the reader may restore a version — DocumentView
   * and the opaque-file viewer both pass their `edit`-ceiling check off the
   * doc GET's `x-dm-capability` echo (the server refuses `rollback` below
   * `edit`). False hides every restore verb, in the rows and in the compare
   * dialog; preview and compare stay. Defaults true (a caller with no ceiling
   * in hand caps nothing), but every mount passes it deliberately.
   */
  canRestore?: boolean;
}): JSX.Element {
  const {
    docHistoryStore,
    ws,
    path,
    dirty,
    request,
    onRestored,
    onPreviewContent,
    verifiedAccount = false,
    currentContent,
    canRestore: restoreAllowed = true,
  } = props;
  const state = useDocHistory(docHistoryStore);

  // Selected (previewed) version — arms the restore control
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Two-step confirm: null = idle, versionId = armed for that row
  const [armedId, setArmedId] = useState<string | null>(null);
  // In-flight restore: holds the versionId being restored
  const [restoringId, setRestoringId] = useState<string | null>(null);
  // Transient restore outcome announcements
  const [restoreFailure, setRestoreFailure] = useState<ListFailure | null>(null);
  const [noopShown, setNoopShown] = useState(false);
  // Preview fetch error — shown inline; selectedId is kept so the row stays
  // selected and the restore control remains reachable even if preview fails.
  const [previewFetchError, setPreviewFetchError] = useState<string | null>(null);
  // The filter (issue #45 T3, four positions since #740 D6) — a client-side
  // view over the loaded rows; paging keeps fetching full pages so clearing it
  // loses nothing.
  const [filter, setFilter] = useState<HistoryFilter>("all");
  // Expanded sync groups, keyed by their NEWEST member's versionId — not by
  // the group's index. A restore prepends a version, which shifts every index
  // by one; keying on position would silently open the wrong group (or close
  // the open one) the moment the list gained a row at the head. A versionId is
  // stable under any mutation of the list.
  const [expandedSync, setExpandedSync] = useState<readonly string[]>([]);
  // Editing groups use the same stable newest-version key as sync groups.
  // Paging can grow a group at its OLD end without changing that identity.
  const [expandedEdits, setExpandedEdits] = useState<readonly string[]>([]);
  // The selected version's fetched content — the compare dialog's left column.
  // Held separately from `onPreviewContent` because that is a notification to
  // the host, not a store this component can read back.
  const [selectedContent, setSelectedContent] = useState<string | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  // #741 D14: the open **What changed in vN** pair, and its own generation
  // counter so a late predecessor fetch never opens over a newer selection.
  const [whatChanged, setWhatChanged] = useState<WhatChangedPair | null>(null);
  const [whatChangedError, setWhatChangedError] = useState<string | null>(null);
  const whatChangedGenRef = useRef(0);
  // Markers are stripped only where the format carries them (the hash's rule).
  const textOnly = supportsMarkers(docFormatForPath(path));
  // Generation counter for preview fetches — prevents a slow prior-version fetch
  // from overwriting the overlay when the user has already selected a newer row
  // (Finding 2 fix). Each call to handleSelectRow increments this; the async
  // continuation checks that the counter has not advanced before applying its result.
  const previewGenRef = useRef(0);

  /** Closes (or abandons) a What-changed compare, dropping any fetch in flight. */
  const closeWhatChanged = useCallback((): void => {
    whatChangedGenRef.current += 1;
    setWhatChanged(null);
    setWhatChangedError(null);
  }, []);

  /**
   * #741 D14: this version against the one before it in the history. Both
   * sides are fetched through the existing `?versionId=` read — no new route —
   * and the newer side reuses the row's preview fetch when it already has it.
   * The current row is fetched by its own id too, never `currentContent`:
   * that is the editor's saved buffer, which can be ahead of a list that has
   * not refreshed.
   */
  const openWhatChanged = useCallback(
    async (
      item: VersionHistoryItem,
      older: VersionHistoryItem,
      haveNewer: string | null,
      ordinals: { ordinal: number | null; olderOrdinal: number | null }
    ): Promise<void> => {
      const gen = ++whatChangedGenRef.current;
      setWhatChangedError(null);
      setCompareOpen(false);
      const fetchContent = async (versionId: string): Promise<string | null> => {
        try {
          const res = await request(versionContentPath(ws, path, versionId));
          if (!res.ok) return null;
          const body = (await res.json()) as Record<string, unknown>;
          return typeof body["content"] === "string" ? body["content"] : null;
        } catch {
          return null;
        }
      };
      const [newer, olderContent] = await Promise.all([
        haveNewer !== null ? Promise.resolve(haveNewer) : fetchContent(item.versionId),
        fetchContent(older.versionId),
      ]);
      if (whatChangedGenRef.current !== gen) return;
      if (newer === null || olderContent === null) {
        // Never a half-invented dialog: say so inline instead.
        setWhatChangedError("Could not load the version before this one.");
        return;
      }
      setWhatChanged({ versionId: item.versionId, newer, older: olderContent, ...ordinals });
    },
    [request, ws, path]
  );

  const handleConfirmRestore = useCallback(
    async (versionId: string): Promise<void> => {
      setRestoringId(versionId);
      setRestoreFailure(null);
      setNoopShown(false);

      let result: RestoreResult;
      let token: RollbackToken;
      try {
        ({ result, token } = await docHistoryStore.rollback(ws, path, versionId));
      } catch {
        // rollback never rejects, but defend anyway
        result = { kind: "failure", failure: { kind: "unreachable" } };
        token = { gen: -1 }; // sentinel: never current
      }

      setRestoringId(null);
      setArmedId(null);

      if (result.kind === "restored") {
        setSelectedId(null);
        setSelectedContent(null);
        setCompareOpen(false);
        closeWhatChanged();
        onPreviewContent(null);
        // Finding 3 fix: only fire onRestored() if the store has not been
        // reset() or re-opened for a different document since the rollback
        // was initiated. isRollbackCurrent() returns false when reset() has
        // run (it bumps rollbackGeneration, invalidating all prior tokens).
        if (docHistoryStore.isRollbackCurrent(token)) {
          onRestored();
        }
      } else if (result.kind === "noop") {
        setNoopShown(true);
      } else {
        // failure
        setRestoreFailure(result.failure);
      }
    },
    [docHistoryStore, ws, path, onRestored, onPreviewContent, closeWhatChanged]
  );

  const handleSelectRow = useCallback(
    async (item: VersionHistoryItem, isCurrent: boolean): Promise<void> => {
      const alreadySelected = selectedId === item.versionId;
      if (alreadySelected) {
        // Deselect
        setSelectedId(null);
        setSelectedContent(null);
        setCompareOpen(false);
        closeWhatChanged();
        setArmedId(null);
        setPreviewFetchError(null);
        onPreviewContent(null);
        setRestoreFailure(null);
        setNoopShown(false);
        return;
      }

      setSelectedId(item.versionId);
      setSelectedContent(null);
      setCompareOpen(false);
      closeWhatChanged();
      setArmedId(null);
      setPreviewFetchError(null);
      setRestoreFailure(null);
      setNoopShown(false);

      // Capture a generation token before the async fetch (Finding 2 fix).
      // If the user selects a different row before this fetch resolves, the
      // token will have advanced and the stale result is discarded — preventing
      // a slow fetch for version A from overwriting the overlay while version B
      // is the selected row.
      const gen = ++previewGenRef.current;

      if (isCurrent) {
        // Current version: clear preview (main prose is already shown)
        onPreviewContent(null);
        return;
      }

      // Fetch the prior version's content for the read-only overlay.
      // Failure is shown inline via previewFetchError (Finding 3 fix): the
      // selection is preserved so the restore control stays reachable, but the
      // live prose is never silently masqueraded as the prior-version preview.
      try {
        const res = await request(versionContentPath(ws, path, item.versionId));
        // Drop the result if a newer selection has already replaced this one.
        if (previewGenRef.current !== gen) return;
        if (!res.ok) {
          setPreviewFetchError("Could not load that version's content.");
          onPreviewContent(null);
          return;
        }
        const body = await res.json() as Record<string, unknown>;
        if (previewGenRef.current !== gen) return;
        const content = typeof body["content"] === "string" ? body["content"] : null;
        setSelectedContent(content);
        onPreviewContent(content);
      } catch {
        if (previewGenRef.current !== gen) return;
        setPreviewFetchError("Could not load that version's content.");
        onPreviewContent(null);
      }
    },
    [selectedId, ws, path, request, onPreviewContent, closeWhatChanged]
  );

  // ---------------------------------------------------------------------------
  // Render by status
  // ---------------------------------------------------------------------------

  if (state.status === "idle" || state.status === "loading") {
    return (
      <aside aria-label="Version history" className="w-80 shrink-0">
        <div
          role="status"
          aria-live="polite"
          aria-busy="true"
          className="px-4 py-6 text-center text-sm text-zinc-500"
        >
          Loading history…
        </div>
      </aside>
    );
  }

  if (state.status === "failed") {
    const { failure } = state;
    const retryable =
      failure.kind === "envelope" ? failure.envelope.retryable : true;
    const message =
      failure.kind === "envelope"
        ? failure.envelope.message
        : "Can't reach DraftMesh right now.";

    return (
      <aside aria-label="Version history" className="w-80 shrink-0">
        <div role="alert" className="px-4 py-6 text-center">
          <p className="text-sm text-zinc-600">{message}</p>
          {retryable ? (
            <button
              type="button"
              onClick={() => void docHistoryStore.retry()}
              className={RETRY_BUTTON_CLASSES}
            >
              Try again
            </button>
          ) : null}
        </div>
      </aside>
    );
  }

  // status === "loaded"
  const { versions, nextCursor, loadingMore, loadMoreFailure, searchTruncated } = state;
  const historyWindowStart = state.historyWindowStart ?? null;
  const purged = state.purged ?? [];

  // "Complete" is the same test the header's ordinal uses (document-view.tsx):
  // the cursor is exhausted and no history window withheld older versions
  // (#596), so counting from the oldest is possible. A search-truncated page
  // still carries a cursor, and a windowed one stops short of v1; both land
  // here as incomplete, and a row is numbered only by the host's own ordinal.
  const historyComplete = historyIsComplete(state);
  const ordinalOf = (item: VersionHistoryItem): number | null =>
    approvalVersionOrdinal(versions, historyComplete, item.versionId);

  const rows: HistoryRow[] = groupHistoryRows(versions);
  // Each position exists only where it can do something (ADR-007: absence, not
  // disablement). A filter that could only ever empty the list teaches the
  // reader that the feature is broken: Decisions needs a decision, and the
  // text split needs every item flagged and both kinds present (#740 D6).
  const hasDecision = historyHasDecision(versions);
  const hasTextSplit = historyHasTextSplit(versions);
  const filterPositions: readonly { value: HistoryFilter; label: string; status: string }[] = [
    { value: "all", label: "All", status: "Showing all versions" },
    ...(hasTextSplit
      ? [
          { value: "text" as const, label: "Text changes", status: "Showing text changes only" },
          { value: "annotations" as const, label: "Annotations", status: "Showing annotations only" },
        ]
      : []),
    ...(hasDecision ? [{ value: "decisions" as const, label: "Decisions", status: "Showing decisions only" }] : []),
  ];
  // A position that went away (a page from an older host, a decision undone)
  // falls back to All rather than leaving the list filtered by a control the
  // reader can no longer see.
  const activeFilter: HistoryFilter = filterPositions.some((p) => p.value === filter) ? filter : "all";
  // Decisions hides everything that is not a decision — including whole sync
  // groups, which are the noise it exists to remove.
  const visibleRows = filterHistoryRows(rows, activeFilter);

  const selectedItem =
    selectedId === null ? undefined : versions.find((v) => v.versionId === selectedId);
  const selectedIsCurrent = selectedItem !== undefined && versions[0] === selectedItem;

  // #741 D14: **What changed in vN** for the selected row at `index` in the
  // ACCUMULATED list — its predecessor is the next-older version there,
  // whatever the filter shows, because "the one before it" is a fact of the
  // history, not of the view. The oldest version, or one whose predecessor is
  // not paged in yet, offers no link (absent, never disabled). The newer side
  // waits for the row's own preview fetch on an earlier row; the current row
  // has none, so it is fetched with the predecessor.
  // One comparison at a time: opening Compare drops a What-changed open still
  // loading, so its late answer never stacks a second aria-modal on this one.
  const openCompare = (): void => {
    closeWhatChanged();
    setCompareOpen(true);
  };
  const whatChangedFor = (item: VersionHistoryItem, index: number): (() => void) | undefined => {
    if (selectedId !== item.versionId) return undefined;
    const older = versions[index + 1];
    if (older === undefined) return undefined;
    const isCurrent = index === 0;
    if (!isCurrent && selectedContent === null) return undefined;
    // An annotation version shares its number with the version before it, so
    // the two columns are named in words rather than as "v3" against "v3".
    const annotation = isAnnotationRow(item);
    return () =>
      void openWhatChanged(item, older, isCurrent ? null : selectedContent, {
        ordinal: annotation ? null : ordinalOf(item),
        olderOrdinal: annotation ? null : ordinalOf(older),
      });
  };

  return (
    <aside
      aria-label="Version history"
      className="flex w-80 max-w-full shrink-0 flex-col gap-3"
    >
      {/* Head strip — the board's `.ihead`: 9px/12px, one hairline, and the
          tab's own filter. Rendered ONLY where a position beyond All can do
          something (see `filterPositions`). */}
      {filterPositions.length > 1 ? (
        <div
          data-dm-inspector-head
          className="-mb-1 flex flex-wrap items-center gap-1.5 border-b border-zinc-200 px-3 py-[9px]"
        >
          <div
            role="group"
            aria-label="History filter"
            className="inline-flex flex-wrap gap-0.5 rounded-lg bg-zinc-100 p-0.5"
          >
            {filterPositions.map((position) => {
              const pressed = activeFilter === position.value;
              return (
                <button
                  key={position.value}
                  type="button"
                  aria-pressed={pressed}
                  aria-label={
                    position.value === "all"
                      ? "Switch to all versions"
                      : position.value === "decisions"
                        ? "Switch to decisions only"
                        : `Switch to ${position.label.toLowerCase()} only`
                  }
                  data-dm-history-filter={position.value}
                  {...(position.value === "decisions" ? { "data-dm-history-decisions-toggle": true } : {})}
                  onClick={() => setFilter(position.value)}
                  className={
                    "h-[26px] whitespace-nowrap rounded-md px-3 text-[13px] focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 " +
                    (pressed
                      ? "bg-white font-semibold text-zinc-900 shadow-sm"
                      : "font-medium text-zinc-600 hover:text-zinc-900")
                  }
                >
                  {position.label}
                </button>
              );
            })}
          </div>
          <span role="status" aria-live="polite" className="sr-only">
            {filterPositions.find((p) => p.value === activeFilter)?.status ?? "Showing all versions"}
          </span>
        </div>
      ) : null}
      {/* UI review 2026-08-02: the visible "Version history" title moved into
          the panel's collapse-header row (document-view.tsx), matching the
          comments panel — a second heading here doubled it. The aside's
          aria-label keeps the region named for AT. */}

      {/* Restore reversibility cue — aria-accessible, never told it's permanent */}
      <p className="sr-only">
        Restoring is reversible — you can restore any version again.
      </p>

      {/* Transient announce: noop */}
      {noopShown ? (
        <p role="status" aria-live="polite" className="text-sm text-zinc-600">
          This is already the current version.
        </p>
      ) : null}

      {/* Transient announce: restore failure */}
      {restoreFailure !== null ? (
        (() => {
          const isStale =
            restoreFailure.kind === "envelope" &&
            restoreFailure.envelope.code === "not_found";
          const retryable =
            restoreFailure.kind === "envelope"
              ? restoreFailure.envelope.retryable
              : true;
          const message =
            restoreFailure.kind === "envelope"
              ? restoreFailure.envelope.message
              : "Can't reach DraftMesh right now.";

          if (isStale) {
            return (
              <p
                role="status"
                aria-live="polite"
                className="text-sm text-zinc-600"
              >
                That version is no longer available. {message}
              </p>
            );
          }
          return (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
              <p className="text-sm text-amber-800">{message}</p>
              {retryable && selectedId !== null ? (
                // Spec AC (line 50b) + NFR (line 57): transport errors require a
                // dedicated retry affordance that re-attempts the rollback — not
                // a dismiss. selectedId is preserved after a failure so the retry
                // targets the same version the user originally chose.
                <button
                  type="button"
                  onClick={() => void handleConfirmRestore(selectedId)}
                  className="mt-1 text-xs font-medium text-amber-700 underline focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500"
                >
                  Try again
                </button>
              ) : null}
            </div>
          );
        })()
      ) : null}

      {/* Inline preview fetch error (Finding 3 fix) — shown when the content
          for the selected prior version could not be loaded. The row stays
          selected (restore control remains reachable) but the live prose is
          NOT shown under the "Previewing" badge — an explicit error is shown
          here instead. Aria-live so screen readers announce the failure. */}
      {previewFetchError !== null ? (
        <p
          role="status"
          aria-live="polite"
          className="text-sm text-amber-700"
        >
          {previewFetchError}
        </p>
      ) : null}
      {whatChangedError !== null ? (
        <p role="status" aria-live="polite" data-dm-what-changed-failed className="text-sm text-amber-700">
          {whatChangedError}
        </p>
      ) : null}

      {/* Version list — one row per `groupHistoryRows` row, so a run of sync
          versions is ONE row until it is expanded. `index` stays the position
          in the accumulated list, because "is this the current version" and the
          version ordinal both key off it and a grouped list cannot be
          re-counted without an off-by-one. */}
      {/* Issue #1708 (spec section 4.8): what a purge left of this path, for
          a reader of deleted files. A record, not a version: no preview, no
          compare, no restore, whatever the filter shows. */}
      {purged.length > 0 ? (
        <ul role="list" aria-label="Purged" data-dm-history-purged="" className="space-y-0.5 px-1">
          {purged.map((record) => (
            <li
              key={record.erasureId}
              data-dm-history-purged-row=""
              className="rounded-lg px-3 py-2 text-sm text-zinc-700 dark:text-zinc-300"
            >
              <span>{purgedRowLine(record)}</span>
              <time dateTime={record.at} className="ml-2 text-xs text-zinc-500">
                {formatShortDate(record.at, Date.now())}
              </time>
            </li>
          ))}
        </ul>
      ) : null}

      <ul role="list" aria-label="Version history" className="space-y-0.5 px-1">
        {visibleRows.map((row) => {
          if (row.kind === "edit-group") {
            const first = row.items[0];
            const groupKey = first?.versionId ?? `edits-${row.firstIndex}`;
            const open = expandedEdits.includes(groupKey);
            return (
              <Fragment key={groupKey}>
                <EditGroupToggle
                  items={row.items}
                  isCurrent={row.firstIndex === 0}
                  verifiedAccount={verifiedAccount}
                  open={open}
                  onToggle={() =>
                    setExpandedEdits((prev) =>
                      prev.includes(groupKey)
                        ? prev.filter((k) => k !== groupKey)
                        : [...prev, groupKey]
                    )
                  }
                />
                {open
                  ? row.items.map((item, memberIndex) => {
                      const index = row.firstIndex + memberIndex;
                      const isCurrent = index === 0;
                      const isSelected = selectedId === item.versionId;
                      const armed = armedId === item.versionId;
                      const restoring = restoringId === item.versionId;
                      const canCompare =
                        currentContent !== undefined && isSelected && selectedContent !== null;
                      return (
                        <VersionRow
                          key={item.versionId}
                          item={item}
                          isCurrent={isCurrent}
                          isSelected={isSelected}
                          armed={armed}
                          dirty={dirty}
                          canRestore={!isCurrent}
                          restoreAllowed={restoreAllowed}
                          restoring={restoring}
                          verifiedAccount={verifiedAccount}
                          ordinal={ordinalOf(item)}
                          onCompare={canCompare ? openCompare : undefined}
                          onWhatChanged={whatChangedFor(item, index)}
                          onSelect={() => void handleSelectRow(item, isCurrent)}
                          onArm={() => setArmedId(item.versionId)}
                          onCancelArm={() => setArmedId(null)}
                          onConfirmRestore={() => void handleConfirmRestore(item.versionId)}
                          indented
                        />
                      );
                    })
                  : null}
              </Fragment>
            );
          }
          if (row.kind === "sync-group") {
            const first = row.items[0];
            const last = row.items[row.items.length - 1];
            const groupKey = first?.versionId ?? `sync-${row.firstIndex}`;
            const open = expandedSync.includes(groupKey);
            return (
              <Fragment key={groupKey}>
                <SyncGroupToggle
                  items={row.items}
                  newestOrdinal={first === undefined ? null : ordinalOf(first)}
                  oldestOrdinal={last === undefined ? null : ordinalOf(last)}
                  open={open}
                  onToggle={() =>
                    setExpandedSync((prev) =>
                      prev.includes(groupKey)
                        ? prev.filter((k) => k !== groupKey)
                        : [...prev, groupKey]
                    )
                  }
                />
                {open
                  ? row.items.map((item) => (
                      <SyncMemberRow
                        key={item.versionId}
                        item={item}
                        ordinal={ordinalOf(item)}
                      />
                    ))
                  : null}
              </Fragment>
            );
          }

          const { item, index } = row;
          // The first item of the accumulated list is always the current version
          // (newest-first from the daemon, confirmed by integration tests).
          // Filtering must not change which row counts as current, which is why
          // the filter drops rows rather than re-indexing them.
          const isCurrent = index === 0;
          const isSelected = selectedId === item.versionId;
          const armed = armedId === item.versionId;
          const restoring = restoringId === item.versionId;
          // canRestore: current version has no restore affordance (nothing older
          // to go back to in its context, and restoring-to-current is a noop —
          // single-version edge also covered).
          const canRestore = !isCurrent;
          // Compare needs BOTH sides: the host's current content and this
          // version's fetched content. Missing either, the link is absent.
          const canCompare =
            currentContent !== undefined && isSelected && selectedContent !== null;

          return (
            <VersionRow
              key={item.versionId}
              item={item}
              isCurrent={isCurrent}
              isSelected={isSelected}
              armed={armed}
              dirty={dirty}
              canRestore={canRestore}
              restoreAllowed={restoreAllowed}
              restoring={restoring}
              verifiedAccount={verifiedAccount}
              ordinal={ordinalOf(item)}
              onCompare={canCompare ? openCompare : undefined}
              onWhatChanged={whatChangedFor(item, index)}
              onSelect={() => void handleSelectRow(item, isCurrent)}
              onArm={() => setArmedId(item.versionId)}
              onCancelArm={() => setArmedId(null)}
              onConfirmRestore={() => {
                void handleConfirmRestore(item.versionId);
              }}
            />
          );
        })}
      </ul>

      {/* Compare dialog. Mounted only with both sides in hand, and it mutates
          nothing: "Restore this version…" closes it and arms THIS row's own
          two-step confirm (never a second aria-modal). */}
      {compareOpen &&
      currentContent !== undefined &&
      selectedContent !== null &&
      selectedItem !== undefined &&
      !selectedIsCurrent ? (
        <HistoryCompare
          older={selectedContent}
          newer={currentContent}
          textOnly={textOnly}
          ordinal={ordinalOf(selectedItem)}
          onClose={() => setCompareOpen(false)}
          onRestore={dirty || !restoreAllowed ? undefined : () => setArmedId(selectedItem.versionId)}
        />
      ) : null}

      {/* #741 D14: **What changed in vN** — this version against the one
          before it. Read-only: no Restore verb, which would be ambiguous here
          (restore which side?); the row's own links still restore. */}
      {whatChanged !== null && whatChanged.versionId === selectedId ? (
        <HistoryCompare
          older={whatChanged.older}
          newer={whatChanged.newer}
          textOnly={textOnly}
          ordinal={whatChanged.olderOrdinal}
          title={whatChangedLabel(whatChanged.ordinal)}
          columnLabel={
            whatChanged.olderOrdinal === null ? "The version before" : `v${whatChanged.olderOrdinal}`
          }
          currentLabel={whatChanged.ordinal === null ? "This version" : `v${whatChanged.ordinal}`}
          onClose={closeWhatChanged}
        />
      ) : null}

      {/* Pagination footer */}
      {/* Finding 4 fix: a failed loadMore keeps the loaded state and surfaces a
          localized retry here rather than replacing the entire panel. */}
      {loadMoreFailure !== null ? (
        <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
          <p className="text-sm text-amber-800">
            {loadMoreFailure.kind === "envelope"
              ? loadMoreFailure.envelope.message
              : "Can't reach DraftMesh right now."}
          </p>
          <button
            type="button"
            onClick={() => void docHistoryStore.loadMore()}
            className="mt-1 text-xs font-medium text-amber-700 underline focus:outline-none focus-visible:ring-1 focus-visible:ring-amber-500"
          >
            Try again
          </button>
        </div>
      ) : nextCursor !== null ? (
        <div className="space-y-1">
          {/* A truncated search has NOT established that older versions exist —
              it ran out of budget looking. Say that, rather than offering
              "Load older versions" and returning an empty page. */}
          {searchTruncated ? (
            <p role="status" className="text-xs text-zinc-400">
              Showing what was found so far — this document has a long history to
              search through.
            </p>
          ) : null}
          <button
            type="button"
            disabled={loadingMore}
            aria-disabled={loadingMore}
            onClick={() => void docHistoryStore.loadMore()}
            className={
              RETRY_BUTTON_CLASSES +
              (loadingMore ? " disabled:opacity-50 cursor-not-allowed" : "")
            }
          >
            {loadingMore
              ? "Loading…"
              : searchTruncated
                ? "Keep searching older history"
                : "Load older versions"}
          </button>
        </div>
      ) : historyWindowStart !== null ? (
        // Issue #596: the store reported a history window — older versions
        // were withheld, so this is NOT the full history. Nothing was deleted.
        <p role="status" className="text-xs text-zinc-400">
          {HISTORY_WINDOW_END_COPY}
        </p>
      ) : (
        <p role="status" className="text-xs text-zinc-400">
          {`That's the full history.`}
        </p>
      )}

      {/* Attribution advisory (IDENT-008) — single-sourced from
          identity-affordance.tsx so the copy never drifts between the two
          surfaces. Rendered once for the whole panel, not per version row.
          Tier-aware (issue #42, Option C): the honest self-asserted line unless
          attribution is genuinely verified (the cloud host), where the copy
          credits the verified account for new versions without over-claiming
          the mixed history (older/agent rows stay self-asserted, ADR-007 §4). */}
      <AttributionAdvisory assurance={verifiedAccount ? "account" : "self-asserted"} />
    </aside>
  );
}

// ---------------------------------------------------------------------------
// VersionPreviewOverlay
// ---------------------------------------------------------------------------

/**
 * Shared content renderer for read-only version stand-ins. Keeping the
 * prior-version and stale-save previews on this one format gate prevents one
 * path from accidentally feeding executable-looking script text to the prose
 * renderer while the other escapes it correctly.
 */
export function ReadOnlyDocumentContent(props: {
  content: string;
  format: DocFormat;
}): JSX.Element {
  if (props.format === "python" || props.format === "shell" || props.format === "css" || props.format === "javascript") {
    return (
      <pre
        data-dm-script-preview
        className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-sm text-zinc-800"
      >
        <code>{props.content}</code>
      </pre>
    );
  }
  return <ProseMarkdown content={props.content} />;
}

/**
 * Read-only overlay that renders a prior version's content.
 * Clearly marked as a preview to distinguish it from the live document.
 * Script content is escaped literal source; all other formats preserve the
 * existing ProseMarkdown behavior. The WEB-004 edit buffer is never touched.
 */
export function VersionPreviewOverlay(props: {
  content: string;
  format: DocFormat;
}): JSX.Element {
  return (
    <div
      role="region"
      aria-label="Preview of a prior version — read only"
      className="rounded-xl border-2 border-zinc-400 bg-zinc-50 p-6"
    >
      <p
        role="status"
        aria-live="polite"
        className="mb-3 text-xs font-semibold uppercase tracking-wide text-zinc-500"
      >
        Previewing a prior version — read only
      </p>
      <ReadOnlyDocumentContent content={props.content} format={props.format} />
    </div>
  );
}
