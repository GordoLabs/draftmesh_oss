// The header's sign-off facts, derived once (epic #406, Phase 0+1).
//
// The phase's rule: Approve / Sign off is gated on DEMAND, not on permission.
// Being allowed to decide is not a reason to draw a decision control on every
// visit — most readers of most documents are allowed and are not being asked.
// There are exactly two demands:
//
//   1. SOMEONE ASKED YOU. An open `approval_request` names the viewer, and the
//      caller has already computed the strict door predicate for it
//      (`addresseeDecideRight`, in the engine) — this module does not re-derive
//      the right, it consumes `askedToDecide` and only picks WHICH ask to name.
//   2. YOUR OWN SIGN-OFF WENT STALE. The viewer's newest standing decision —
//      "approved" OR "changes_requested" (#741 D2, matching the phone) — and
//      the prose has moved since. Nobody has to ask: the reviewer's own record
//      is the thing that no longer describes the document, and only they can
//      renew it.
//
// Everything else — an editor who could approve, an owner who has not been
// asked — gets no header control at all. The verb still exists in the overflow
// and the command palette (six owner decisions, settled by the boards), so
// nothing becomes unreachable; it stops being drawn unasked.
//
// The CHIP is a separate question from the demand. It states the document's
// standing (approved / reviewed / outdated / changes requested) whoever is
// looking, and is present for readers who are owed nothing.
//
// Issue #887 spec D10 ("an author must approve"): the chip is derived from the
// AGGREGATE standing (`signoffStanding`), not from the newest decision by
// anyone. A Reviewer-seat approval (payload `seat: "reviewer"`) is recorded
// and shown as "Reviewed · awaiting an author", and it never turns an author's
// standing approval back into anything less: author approves, a reviewer
// approves later, the chip still says Approved.

import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";
import { isGuestPrincipalId, signoffStanding, standingApprovals } from "@draftmesh/contracts";
import {
  approvalVersionOrdinal,
  currentVersionOrdinal,
  type OrdinalVersion,
} from "../workspaces/approval-version-ordinal";
import { makeIsAddressee, makeIsSelf } from "../workspaces/signoff-identity";
import type { CurrentPrincipal } from "../workspaces/identity-store";

/** The state chip in the one constant header row. `null` means no approval
 *  record at all — the header then prints no chip rather than "not approved",
 *  which is a claim nobody made. */
export type SignoffChip = {
  /** "reviewed" (#887 D10): only Reviewer-seat approvals stand on the current
   *  text — recorded, but the document still awaits an author's approval. */
  kind: "approved" | "reviewed" | "outdated" | "changes";
  versionId: string | null;
  ordinal: number | null;
  by: string | null;
  at: string | null;
  external: boolean;
  /** #887 D10: an "outdated" chip whose record is a Reviewer-seat approval
   *  (no author approval stands at all), so the label must not say
   *  "Approved". Optional: absent means an author's record. */
  reviewer?: boolean;
  /** #741 D11: the standing `approved` decisions — any seat, internal or
   *  external — whose text has moved, on a chip that still reads "Approved"
   *  or "Reviewed". The weakest signature shows beside the aggregate instead
   *  of hiding behind it ("Approved · v22 · 1 outdated"). Newest first.
   *  Absent when there are none, and on every other kind: an "outdated" chip
   *  already says it, and a stale `changes_requested` is the loop closing. */
  outdated?: OutdatedSignature[];
};

/** One out-of-date approval the chip counts (#741 D11). */
export type OutdatedSignature = {
  by: string | null;
  ordinal: number | null;
  external: boolean;
};

/** Why the header is drawing a review control at all. */
export type ReviewOwed =
  | {
      kind: "asked";
      request: Annotation;
      requester: string | null;
      /** #1484: the viewer asked herself (an owner approving her own document). */
      selfAsked?: boolean;
    }
  | { kind: "stale"; approval: Annotation; decision: "approved" | "changes_requested" };

export interface HeaderSignoffState {
  chip: SignoffChip | null;
  reviewOwed: ReviewOwed | null;
  /** Every open ask on the document, in document order — the sign-off block
   *  renders these and the header counts them. Not filtered to the viewer:
   *  "who else is being waited on" is a fact the document carries. */
  openAsks: Annotation[];
  /** The viewer's own newest standing decision, or null. Distinct from the
   *  chip's marker: the chip is the DOCUMENT's aggregate standing (#887 D10). */
  myLastApproval: Annotation | null;
  /** The ordinal of the version on screen, for "Review v41…". */
  currentOrdinal: number | null;
}

/** Decision time as epoch ms; an unparseable timestamp sorts oldest — the same
 *  rule `reviewer-key.ts` and the approval toolbar both use. */
function decidedAt(marker: Annotation): number {
  const ms = Date.parse(marker.timestamp ?? "");
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/** Newest by timestamp, ties to the later marker in document order — so this
 *  and `standingApprovals`' own tie-break agree. */
function newest(markers: readonly Annotation[]): Annotation | null {
  let best: Annotation | null = null;
  for (const m of markers) {
    if (best === null || decidedAt(m) >= decidedAt(best)) best = m;
  }
  return best;
}

export function headerSignoffState(input: {
  markers: readonly Annotation[];
  /** The document's current markers-stripped hash. `""` means an older daemon
   *  gave us nothing to compare against — never accuse a record of staleness
   *  on no evidence (the toolbar's rule, verbatim). */
  contentHash: string;
  self: CurrentPrincipal | null;
  /** May the viewer record a decision at all? Gates the STALE demand only:
   *  being asked is its own admission. */
  canDecide: boolean;
  /** The strict door predicate the caller computed with the engine's
   *  `addresseeDecideRight`. This module never re-derives it. */
  askedToDecide: boolean;
  history?: { versions: readonly OrdinalVersion[]; complete: boolean } | null;
  currentVersionId?: string | null;
  /** The cloud host's cross-tenant deciders. Read ONLY for the out-of-date
   *  sentences' "(external)" (#741 D11), so they agree with the record's
   *  rows; the chip's aggregate stays on the guest-stamp shape, as above. */
  externalDeciders?: readonly string[];
}): HeaderSignoffState {
  const { markers, contentHash, self, canDecide, askedToDecide } = input;
  const isSelf = makeIsSelf(self);

  const openAsks = markers.filter((m) => m.type === "approval_request" && m.status === "open");

  const standing = standingApprovals([...markers]);
  const payloadOf = (a: Annotation): ApprovalPayload => a.payload as ApprovalPayload;
  const isStale = (a: Annotation): boolean =>
    contentHash !== "" && payloadOf(a).contentHash !== contentHash;

  /**
   * Is this decision the viewer's own? The ref is built ONLY when the marker
   * carries a principalId, which is the branch where `refMatchesStamp`
   * compares ids and never looks at a name (approval-controls' rule): a
   * display-name match must never claim someone else's signature as yours.
   */
  const decisionIsMine = (a: Annotation): boolean =>
    a.principalId !== undefined &&
    a.principalId !== "" &&
    isSelf({ name: a.author ?? "", principalId: a.principalId });

  const myLastApproval = newest(standing.filter(decisionIsMine));

  // The asks that LOOSELY name the viewer — `makeIsSelf`/`refMatchesStamp`,
  // which matches a display name when the ref carries no id. Exactly the rule
  // `SignoffAsks` uses to mark a card "mine", so the header and the card agree
  // about whose business an ask is.
  const looselyMine = openAsks.filter((m) => m.assignedTo !== undefined && isSelf(m.assignedTo));

  // The demand. Asked BEATS stale: someone is waiting on a specific answer,
  // and that is the sentence to print. `openAsks.length === 0` with
  // `askedToDecide` true cannot honestly name a request, so it falls through
  // rather than returning an "asked" state with nothing behind it.
  //
  // `askedToDecide` is the strict, id-matched door. A typed name can keep an
  // ask card visible under Open, but it does not create an "asked" demand in
  // the header. An editor can still decide through their ordinary grant.
  //
  // Issue #1484: an ask the viewer addressed to HERSELF, by id, is a demand
  // too — it is how an owner approves her own document. The addressee door
  // never admits a self-made ask (#269), so `askedToDecide` stays false for
  // it; the viewer decides by her own grant instead, which is `canDecide`
  // here (with `askedToDecide` false, `canDecide` is the capability half
  // alone). Strict by id, like the door: a name-only ask is no demand.
  const isAddressee = makeIsAddressee(self);
  const selfAsked =
    canDecide && openAsks.some((m) => m.assignedTo !== undefined && isAddressee(m.assignedTo));
  let reviewOwed: ReviewOwed | null = null;
  if ((askedToDecide || selfAsked) && openAsks.length > 0) {
    // The ask addressed to the viewer, if one of them is — with several open,
    // the one naming them is the one they can answer. Otherwise the newest,
    // so the control at least points at live business.
    const mine = looselyMine;
    const request = (mine.length > 0 ? newest(mine) : newest(openAsks)) as Annotation;
    const askedBySelf =
      request.principalId !== undefined &&
      request.principalId !== "" &&
      isSelf({ name: "", principalId: request.principalId });
    reviewOwed = {
      kind: "asked",
      request,
      requester: request.author,
      ...(askedBySelf ? { selfAsked: true } : {}),
    };
  } else if (canDecide && myLastApproval !== null && isStale(myLastApproval)) {
    // Either decision (#741 D2): a request for changes the document has since
    // moved past is as much the viewer's to renew as an approval.
    reviewOwed = {
      kind: "stale",
      approval: myLastApproval,
      decision: payloadOf(myLastApproval).decision === "changes_requested" ? "changes_requested" : "approved",
    };
  }

  // The chip states the DOCUMENT's standing, not the viewer's (#887 D10).
  //
  //   1. A newest standing `changes_requested` — anyone's, a reviewer's
  //      included — reads "Changes requested", as before: a request for
  //      changes is always visible, whoever makes it.
  //   2. Otherwise the aggregate decides. `approved` names the newest current
  //      AUTHOR approval (internal, not reviewer-stamped), so a reviewer's
  //      later approval never displaces it; `awaiting_author` reads
  //      "Reviewed" and names the newest current reviewer approval.
  //   3. `awaiting_internal` and `none` keep the newest-standing rendering:
  //      a guest-only approval as before, stale-only as "outdated".
  const isReviewer = (a: Annotation): boolean => payloadOf(a).seat === "reviewer";
  const isApproved = (a: Annotation): boolean => payloadOf(a).decision === "approved";
  const isExternal = (a: Annotation): boolean => isGuestPrincipalId(a.principalId);
  const aggregate = signoffStanding(
    standing.map((a) => ({
      decision: payloadOf(a).decision,
      // A guest stamp is external by its `gl_` shape (ADR-008 Amendment §B).
      // The cloud host's `externalDeciders` list is NOT read here: the header
      // chip is one word and the record panel is where the roll-up lives.
      external: isExternal(a),
      stale: isStale(a),
      reviewer: isReviewer(a),
    }))
  );
  const newestStanding = newest(standing);
  let chip: SignoffChip | null = null;
  if (newestStanding !== null) {
    let kind: SignoffChip["kind"];
    let record: Annotation = newestStanding;
    let reviewerRecord = false;
    if (!isApproved(newestStanding)) {
      kind = "changes";
    } else if (aggregate === "approved") {
      kind = "approved";
      record =
        newest(standing.filter((a) => isApproved(a) && !isStale(a) && !isReviewer(a) && !isExternal(a))) ??
        newestStanding;
    } else if (aggregate === "awaiting_author") {
      kind = "reviewed";
      record = newest(standing.filter((a) => isApproved(a) && !isStale(a) && isReviewer(a))) ?? newestStanding;
    } else {
      kind = isStale(newestStanding) ? "outdated" : "approved";
      if (isReviewer(newestStanding)) {
        // Only a STALE reviewer approval gets here (a current one makes the
        // aggregate `awaiting_author`). An author's older record, stale too,
        // is the truer "Approved (outdated)"; with none, say "Reviewed".
        const author = newest(standing.filter((a) => isApproved(a) && !isReviewer(a)));
        if (author !== null) record = author;
        else reviewerRecord = true;
      }
    }
    const payload = payloadOf(record);
    const versionId = typeof payload.versionId === "string" && payload.versionId !== ""
      ? payload.versionId
      : null;
    const ordinalOf = (a: Annotation): number | null =>
      approvalVersionOrdinal(
        input.history?.versions ?? [],
        input.history?.complete === true,
        payloadOf(a).versionId
      );
    // #741 D11: a count beside the aggregate, never a change to it. Only the
    // two kinds that read as standing can hide a stale co-signer.
    const outdated: OutdatedSignature[] =
      kind === "approved" || kind === "reviewed"
        ? standing
            .filter((a) => isApproved(a) && isStale(a))
            .sort((x, y) => decidedAt(y) - decidedAt(x))
            .map((a) => ({
              by: a.author,
              ordinal: ordinalOf(a),
              external:
                isExternal(a) ||
                (a.principalId !== undefined && (input.externalDeciders ?? []).includes(a.principalId)),
            }))
        : [];
    chip = {
      kind,
      versionId,
      ordinal: ordinalOf(record),
      by: record.author,
      at: record.timestamp ?? null,
      external: isExternal(record),
      ...(reviewerRecord ? { reviewer: true } : {}),
      ...(outdated.length > 0 ? { outdated } : {}),
    };
  }

  return {
    chip,
    reviewOwed,
    openAsks,
    myLastApproval,
    // The read's id is the workspace-global HEAD; `currentVersionOrdinal`
    // falls back to this document's newest capture when HEAD moved on
    // another document (see its doc comment).
    currentOrdinal: currentVersionOrdinal(
      input.history?.versions ?? [],
      input.history?.complete === true,
      input.currentVersionId
    ),
  };
}

/**
 * The header button's words — "Review v41…" when the version on screen can be
 * numbered, "Review…" when it cannot, and `null` when nothing is owed (which
 * is also when no button is drawn).
 *
 * The ellipsis is one character (U+2026), as the boards print it.
 */
export function reviewLabel(state: HeaderSignoffState): string | null {
  if (state.reviewOwed === null) return null;
  return state.currentOrdinal === null ? "Review…" : `Review v${state.currentOrdinal}…`;
}
