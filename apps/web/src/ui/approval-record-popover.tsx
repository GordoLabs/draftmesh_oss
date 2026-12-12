// The sign-off RECORD, behind the header's state chip (epic #406, Phase 0+1).
//
// The record used to be the header: one chip per standing decision, laid out
// in the toolbar itself, with a counts line and a "Show record (5)" disclosure
// once it grew past three (#276 D4). That is what made the header a variable-
// height ticker tape. The phase's answer is that the CHIP is the header's
// whole statement of standing — one word plus a version — and the record is
// one click behind it, where there is room for all of it at once.
//
// So the disclosure is gone, and with it `DECISION_STACK_COLLAPSE_AT`: the
// popover is itself the disclosure, and a record that had to be expanded
// inside a panel you already opened would be two clicks for one fact. What
// survives untouched is everything the record was FOR:
//
//   - One row per standing decision, never an aggregate verdict across
//     reviewers (spec D4 / AC6). Two people's mixed decisions sit side by side.
//   - `decisionSummaryLine` as the first line, computed from THE SAME array
//     this component renders (invariant I4). A summary derived from anything
//     else is how a summary starts lying about its own record.
//   - "you" on the viewer's own decision (#276 D6), and never on a display-name
//     match alone — the caller builds `mine` from a principalId comparison.
//   - The view affordance NAMES WHAT IT OPENS (#276 D5): "View approved
//     version" under an approval, "View that version" under a request for
//     changes. Same handler, same pinned id, and the opaque versionId never
//     reaches the DOM.
//   - The awaiting-internal clause (ADR-008 Amendment §B) — an external
//     approval never stands alone — and the awaiting-author clause (#887
//     D10): a Reviewer-seat approval never stands alone either. Its row says
//     "(reviewer)", and the counts call it "reviewed", never "approved".
//
// One thing did change on purpose: the "when" is a RELATIVE time
// (`formatRelativeTime`) with the full moment in `title`, not the history
// panel's `formatWhen`. A record that spans weeks reads better as "3d" than as
// a wall-clock stamp, and the exact moment is one hover away — the boards print
// relative ages everywhere a time appears in chrome. That title is the date,
// the minute and the zone (#740 D12), because a signer copying the time into a
// record of their own needs all three.
//
// `decisionSummaryLine` is COPIED here, not imported from approval-controls.tsx:
// that file is scheduled for deletion once nothing imports it, and importing
// from it would pin it in place.

import { useEffect, useRef, useState, type JSX } from "react";
import type { PrincipalKind } from "@draftmesh/contracts";
import { decisionByline } from "@draftmesh/contracts";
import { AuthorKindBadge, authorLabel } from "./author-label";
import { absoluteTimeTitle, formatRelativeTime } from "./relative-time";
import { sameTextClause } from "@draftmesh/engine/history/same-text";
import { seeChangesFailure } from "./review-popover";

/** What `signoffStanding` returns (ADR-008 Amendment §B, #887 D10.1). */
export type SignoffStanding = "approved" | "awaiting_author" | "awaiting_internal" | "none";

/**
 * One standing decision, flattened for rendering. The caller owns every
 * judgement in here — whose it is, whether it is stale, whether the decider is
 * external — so this component cannot reach a different answer than the header
 * chip sitting above it did.
 */
export interface ApprovalRecordEntry {
  /** The marker id; the React key. Never rendered. */
  id: string;
  decision: "approved" | "changes_requested";
  external: boolean;
  stale: boolean;
  /**
   * #887 D10.2: the marker carries the Reviewer-seat stamp (`seat:
   * "reviewer"`). Optional; absent means an author's decision.
   */
  reviewer?: boolean | undefined;
  /** The viewer's own decision (#276 D6) — decided by principalId, never name. */
  mine: boolean;
  author: string | null;
  principalId?: string | undefined;
  principalKind?: PrincipalKind | null | undefined;
  /** Phase 4: the person an agent decider worked for, read off the marker. */
  onBehalfOf?: { name: string } | null | undefined;
  /** ISO timestamp, or null when the marker carried none. */
  timestamp: string | null;
  /** The approved version's ordinal, or null when history cannot number it. */
  ordinal: number | null;
  /**
   * #740 D9: the earlier version whose text the pinned one repeats — "· same
   * text as v18" — or null. Printed only beside `ordinal`.
   */
  sameTextAs?: number | null | undefined;
  /**
   * #740 D13: the decider had changed this text themselves, at or before the
   * pinned version. Display only; it changes nothing about the decision.
   */
  alsoEdited?: boolean | undefined;
  /** The pinned versionId — routed to the handler, NEVER placed in the DOM. */
  versionId: string | null;
  note: string | null;
}

/**
 * The record as one line of COUNTS, never names (#276 D4) — the reviewers
 * strip's own grammar. Pure, so the grammar is testable without a render.
 *
 * Zero-count parts are omitted; the surviving parts join with " · ".
 *
 * Lifted verbatim from `approval-controls.tsx` (which this phase retires) so
 * nothing imports that file to reach it.
 */
export function decisionSummaryLine(input: {
  approvals: readonly {
    decision: "approved" | "changes_requested";
    external: boolean;
    stale: boolean;
    reviewer?: boolean | undefined;
  }[];
  standing: SignoffStanding;
}): string {
  const parts: string[] = [];
  // #887 D10: a Reviewer-seat approval is counted as "reviewed", never in
  // either approved count — the summary must not say "approved" for a
  // document no author has approved.
  const reviewed = input.approvals.filter(
    (a) => a.decision === "approved" && a.reviewer === true
  ).length;
  const internalApproved = input.approvals.filter(
    (a) => a.decision === "approved" && a.reviewer !== true && !a.external
  ).length;
  const externalApproved = input.approvals.filter(
    (a) => a.decision === "approved" && a.reviewer !== true && a.external
  ).length;
  // Changes-requested is counted internal and external TOGETHER: the (external)
  // marking earns its place beside an approval (ADR-008 §B: an external
  // approval never stands alone), but nobody's request for changes is
  // qualified by where they sit.
  const changesRequested = input.approvals.filter((a) => a.decision === "changes_requested").length;
  if (internalApproved > 0) parts.push(`${internalApproved} approved`);
  if (externalApproved > 0) parts.push(`${externalApproved} approved (external)`);
  if (reviewed > 0) parts.push(`${reviewed} reviewed`);
  if (changesRequested > 0) parts.push(`${changesRequested} changes requested`);
  const stale = input.approvals.filter((a) => a.stale).length;
  if (stale > 0) {
    parts.push(
      stale === input.approvals.length ? "all on earlier versions" : `${stale} on earlier versions`
    );
  }
  if (input.standing === "awaiting_internal") parts.push("awaiting an internal sign-off");
  if (input.standing === "awaiting_author") parts.push("awaiting an author's approval");
  return parts.join(" · ");
}

/** "Approved (external) by you" / "Approved (reviewer) by Raj" — the row's
 *  sentence. The "(reviewer)" tag (#887 D10) marks a Reviewer-seat decision. */
export function recordRowLabel(entry: ApprovalRecordEntry): string {
  const verb = entry.decision === "approved" ? "approved" : "changes_requested";
  const who = entry.mine ? "you" : authorLabel(entry.author);
  // Phase 4: the shared byline, so an agent's decision reads "(agent, for X)".
  const byline = decisionByline(verb, {
    name: who,
    ...(entry.principalKind !== null && entry.principalKind !== undefined
      ? { principalKind: entry.principalKind }
      : {}),
    onBehalfOf: entry.onBehalfOf ?? null,
  });
  const tags = `${entry.external ? " (external)" : ""}${entry.reviewer === true ? " (reviewer)" : ""}`;
  if (tags === "") return byline;
  // The seat and external tags sit between the verb and "by" ("Approved
  // (external) by you"): splice them in after the byline's verb phrase.
  const phrase = verb === "approved" ? "Approved by " : "Changes requested by ";
  if (!byline.startsWith(phrase)) return byline;
  return `${phrase.slice(0, -" by ".length)}${tags} by ${byline.slice(phrase.length)}`;
}

/**
 * The view-version failure line. Second person ("the version you requested
 * changes on") ONLY on the viewer's own row; someone else's request for
 * changes gets the neutral sentence, and an approval names what it opens.
 */
export function viewVersionFailureLine(
  viewed: { decision: "approved" | "changes_requested"; mine: boolean } | null
): string {
  if (viewed !== null && viewed.mine) return seeChangesFailure(viewed.decision);
  if (viewed !== null && viewed.decision === "changes_requested") return "Could not load that version.";
  return "Could not load the approved version.";
}

export interface ApprovalRecordPopoverProps {
  /** Standing decisions, in render order — current before stale, newest first,
   *  except that out-of-date approvals the chip counts lead (#741 D11). */
  entries: readonly ApprovalRecordEntry[];
  /** `signoffStanding` over the SAME entries (ADR-008 Amendment §B, #887 D10). */
  standing: SignoffStanding;
  /** Injected clock, so the relative ages are deterministic. */
  now: number;
  /** Route to the read-only preview of a decided version. Absent hides the arm. */
  onViewApprovedVersion?: ((versionId: string) => void) | undefined;
  /** The last view-version fetch failed — shown as an inline status. */
  viewVersionFailed?: boolean | undefined;
  /**
   * "See changes since vN" on the viewer's OWN stale row (#741 D4). Absent
   * hides the arm; other people's rows never get it. The label is computed by
   * the parent from the same target the review popover uses, so the two entry
   * points cannot name different bases.
   *
   * `markerId` is the target decision's marker: the link sits on THAT row
   * only. With principal aliases a viewer can own several stale rows, and
   * every one of them opening the newest decision's base would put a link
   * under a row that compares something else.
   */
  seeChanges?: { label: string; markerId: string; onOpen: () => void } | undefined;
  /** The compare's fetch failure, inline (#741 D6). */
  seeChangesFailure?: string | null | undefined;
  onClose: () => void;
}

export function ApprovalRecordPopover(props: ApprovalRecordPopoverProps): JSX.Element {
  // Which decision the last "View …version" was for — and whose — so a
  // failure line names it (#741 §7) rather than calling a request for changes
  // an approval, and never says "you" about someone else's row.
  const [viewed, setViewed] = useState<{
    decision: "approved" | "changes_requested";
    mine: boolean;
  } | null>(null);
  // FOCUS MOVES IN, AND COMES BACK OUT WHERE IT STARTED.
  //
  // The Escape handler below is bound on this element, so it only ever fired
  // when focus was already somewhere inside — and nothing put it there. A chip
  // click left focus on the chip, which is OUTSIDE this subtree, so the one
  // dismissal a keyboard user reaches for did nothing.
  //
  // The DIALOG ITSELF takes focus (`tabIndex={-1}`), not its first focusable
  // child: a record of one decision with no pinned versionId has NO focusable
  // child at all (the view-version button is gated on both a versionId and a
  // handler), and "focus the first focusable" would leave that record exactly
  // as unreachable as before. Focusing the container also lands the reader on
  // the dialog's own accessible name rather than mid-record.
  //
  // Restoration is on UNMOUNT rather than in `onClose`, because the popover is
  // dismissed four ways — Escape, an outside click, a second chip press, and
  // the parent's `dismissKey` — and only one of them runs through `onClose`.
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const restoreTo = document.activeElement;
    dialogRef.current?.focus();
    return () => {
      // Only if it is still in the document and still focusable — the chip can
      // be gone by the time this runs (a doc switch closes the popover).
      if (restoreTo instanceof HTMLElement && restoreTo.isConnected) restoreTo.focus();
    };
  }, []);

  const summary = decisionSummaryLine({
    approvals: props.entries.map((e) => ({
      decision: e.decision,
      external: e.external,
      stale: e.stale,
      reviewer: e.reviewer === true,
    })),
    standing: props.standing,
  });

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label="Sign-off record"
      data-dm-approval-record
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // stopPropagation: the document view binds Escape for its own
        // dismissals, and a record panel must not close two things at once.
        e.stopPropagation();
        props.onClose();
      }}
      // `absolute`: the record hangs off the header row and never adds to it.
      className="absolute right-0 top-full z-40 mt-2 w-[360px] rounded-2xl border border-zinc-200 bg-white p-4 text-left shadow-[0_12px_32px_rgba(23,38,50,.2)]"
    >
      {/* The headline of the record, always — one line of counts over the rows
          it counts (I4). */}
      <p data-dm-decision-summary className="m-0 text-xs font-medium text-zinc-600">
        {summary}
      </p>

      <div className="mt-3 flex flex-col gap-3">
        {props.entries.map((entry) => {
          const when = formatRelativeTime(entry.timestamp, props.now);
          const whenTitle = absoluteTimeTitle(entry.timestamp);
          const canView = entry.versionId !== null && props.onViewApprovedVersion !== undefined;
          const canCompare =
            props.seeChanges !== undefined &&
            entry.id === props.seeChanges.markerId &&
            entry.mine &&
            entry.stale &&
            entry.versionId !== null;
          return (
            <span
              key={entry.id}
              data-dm-approval-badge={entry.decision}
              data-dm-approval-stale={entry.stale ? "true" : "false"}
              data-dm-approval-external={entry.external ? "true" : "false"}
              data-dm-approval-reviewer={entry.reviewer === true ? "true" : "false"}
              className="flex flex-col items-start gap-0.5"
            >
              <span
                className={
                  "inline-flex flex-wrap items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium " +
                  (entry.stale
                    ? "border-zinc-300 bg-zinc-50 text-zinc-500"
                    : entry.decision === "approved"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                      : "border-amber-200 bg-amber-50 text-amber-700")
                }
              >
                <span>{recordRowLabel(entry)}</span>
                <AuthorKindBadge
                  principalId={entry.principalId}
                  principalKind={entry.principalKind}
                />
                {entry.ordinal !== null ? (
                  <span data-dm-approval-version>· v{entry.ordinal}</span>
                ) : null}
                {entry.ordinal !== null && entry.sameTextAs !== null && entry.sameTextAs !== undefined ? (
                  <span data-dm-approval-same-text={entry.sameTextAs}>· {sameTextClause(entry.sameTextAs)}</span>
                ) : null}
                {when !== "" ? (
                  <span data-dm-approval-when title={whenTitle}>
                    · {when}
                  </span>
                ) : null}
                {entry.stale ? <span className="italic">· content changed since</span> : null}
                {entry.alsoEdited === true ? (
                  <span data-dm-approval-also-edited>· also edited this text</span>
                ) : null}
              </span>
              {entry.note !== null ? (
                // The note is part of the record — visible text, not a
                // tooltip, so it reaches touch devices and screen readers.
                <span data-dm-approval-note className="max-w-72 text-xs text-zinc-600">
                  {entry.note}
                </span>
              ) : null}
              {canView ? (
                <button
                  type="button"
                  data-dm-approval-view-version
                  onClick={() => {
                    setViewed({
                      decision: entry.decision === "changes_requested" ? "changes_requested" : "approved",
                      mine: entry.mine,
                    });
                    props.onViewApprovedVersion!(entry.versionId!);
                  }}
                  className="text-xs font-medium text-zinc-600 underline hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                >
                  {/* The affordance names what it opens (#276 D5): "View
                      approved version" under a changes-requested chip was not
                      a sentence that should exist. */}
                  {entry.decision === "approved" ? "View approved version" : "View that version"}
                </button>
              ) : null}
              {canCompare ? (
                <button
                  type="button"
                  data-dm-approval-see-changes
                  onClick={props.seeChanges!.onOpen}
                  className="text-xs font-medium text-accent underline hover:text-accent-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400"
                >
                  {props.seeChanges!.label}
                </button>
              ) : null}
            </span>
          );
        })}
      </div>

      {/* ADR-008 Amendment §B: the document is APPROVED only on an internal
          member's say-so. Rendered beside the rows — it says who is enough,
          never who is right, so every decision still shows on its own. */}
      {props.standing === "awaiting_internal" ? (
        <span
          data-dm-signoff-standing="awaiting_internal"
          className="mt-3 inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-700"
        >
          Awaiting an internal sign-off
        </span>
      ) : null}
      {/* #887 D10: a Reviewer-seat approval is recorded beside the rows, but
          the version is approved only once an author approves it. */}
      {props.standing === "awaiting_author" ? (
        <span
          data-dm-signoff-standing="awaiting_author"
          className="mt-3 inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-xs font-medium text-sky-700"
        >
          Reviewed · awaiting an author
        </span>
      ) : null}
      {props.viewVersionFailed === true ? (
        <span role="status" aria-live="polite" className="mt-2 block text-[13px] text-amber-700">
          {viewVersionFailureLine(viewed)}
        </span>
      ) : null}
      {props.seeChangesFailure !== undefined && props.seeChangesFailure !== null ? (
        <span
          role="status"
          data-dm-approval-see-changes-failed
          className="mt-2 block text-[13px] text-red-700"
        >
          {props.seeChangesFailure}
        </span>
      ) : null}
    </div>
  );
}
