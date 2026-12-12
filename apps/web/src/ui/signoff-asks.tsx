import { mentionableAvailability } from "../workspaces/mentionables";
// Sign-off, asked and answered where you comment (issue #333, spec
// signoff-via-comment-design D2/D3/D4).
//
// An `approval_request` marker is already a comment in every respect that
// matters: it is addressed, it carries a message, it has replies, and it
// resolves. It was only ever *rendered* as a toolbar row. This block gives it
// the two doors it should have had:
//
//   1. the ASK — the toolbar's people picker, moved into the Comments panel as
//      an "Ask for sign-off" composer (D2);
//   2. the ANSWER — Approve / Request changes on the card itself, for the one
//      person that card is addressed to (D4).
//
// The marker does not change: no new type, no migration, no new write shape
// (D1). Asks stay OUT of chip numbering, the margin and the comment count —
// document-view's `isHeaderOnlyMarker` still excludes both sign-off types, and
// this block reads the marker list directly, exactly as the header does (D3).
//
// The block renders NOTHING when there are no open asks and no ask affordance:
// an empty heading over a document nobody has been asked about is noise, the
// same argument NeedsDeciding makes for itself.
//
// THE ASK'S OUTCOME IS REPORTED HERE, beside the composer it re-seeds. The
// toolbar keeps the DECISION's own `failed` / `content-changed` lines, because
// it is always on screen and a decision can be recorded from either surface;
// an ask can only be made here, so a `partial` or `failed` ask that announced
// itself in the toolbar would sit nowhere near the composer holding the retry.
// `partial` is the one that must never be worded as a success: it moved HEAD
// and one card really did appear, so silence there reads as "everyone was
// asked" (issue #333 verify round 1).
//
// COMPOSED TEXT SURVIVES THE PANEL (invariant 6). This block lives behind
// `commentsExpanded`, which History and the Agents panel can arbitrate closed —
// so the composition is mirrored into signoff-draft-memory on every keystroke
// and re-seeded on mount. The toolbar's picker never needed that; it was never
// unmounted.

import { useEffect, useId, useRef, useState, type JSX } from "react";
import type { Annotation, ApprovalRequestPayload, MarkerRequirement, PrincipalRef } from "@draftmesh/contracts";
import { HumanDecisionBadge, RequiresSelect, requiresToSend, type RequiresChoice } from "./human-decision-badge";
import { nameAddressesDisplayName } from "@draftmesh/engine/docs/principal-match";
import type { ApprovalDecision, ApprovalOpState } from "../workspaces/approval-op-store";
import type { SignoffRequestOpState } from "../workspaces/signoff-request-op-store";
import {
  approvalVersionOrdinal,
  currentVersionOrdinal,
  textEditedOrdinal,
  type NumberedVersion,
} from "../workspaces/approval-version-ordinal";
import { dedupePrincipalRefs, resolveTypedRef } from "../workspaces/mentions";
import {
  approvalFailureMessage,
  decideBlockSentence,
} from "../workspaces/approval-failure-message";
import {
  PENDING_GRANTEE_ASK_MESSAGE,
  type PendingGrantee,
  UNLINKED_ADDRESSEE_HINT,
  UNLINKED_ADDRESSEE_RESEND_HINT,
  UNKNOWN_ACCOUNT_HINT,
  addresseeLabelWithEvidence,
  decideBlockForAsk,
  makeIsAddressee,
  makeIsSelf,
  selfPrincipalIdSet,
  askAlreadyNames,
  isUnknownAccountAddressee,
  nameMatchesPendingGrantee,
  resendLabel,
  resendTarget,
  resendTitle,
  signoffSelfRef,
  typedSignoffPool,
} from "../workspaces/signoff-identity";
import { isUnlinkedAddressee } from "@draftmesh/engine/docs/addressee-decide-right";
import {
  forgetSignoffDraft,
  readSignoffDraft,
  rememberSignoffDraft,
} from "../workspaces/signoff-draft-memory";
import type { CurrentPrincipal } from "../workspaces/identity-store";
import { authorLabel, AuthorKindBadge } from "./author-label";
import { isCalendarDate, isGuestPrincipalId, normalizeRequirement } from "@draftmesh/contracts";
import { chipInitials } from "./annotation-chip";
import { absoluteTimeTitle, formatRelativeTime } from "./relative-time";
import { ReviewPopover, seeChangesLabel } from "./review-popover";
import {
  SignoffCompareDialog,
  targetKey,
  useSignoffCompare,
  type LoadCurrentRead,
  type LoadVersionContent,
  type SeeChangesTarget,
  type SignoffPin,
} from "./signoff-compare";
import {
  dueDateLabel,
  dueState,
  localDateKey,
  requestDueDate,
  sortByDueDate,
} from "../workspaces/signoff-due-date";

/** The one card the confirming step belongs to, and which arm it is. One
 *  viewer can hold TWO open asks (two people asked them), so a bare decision
 *  would open the panel on every card of theirs at once. */
interface ConfirmTarget {
  markerId: string;
  decision: ApprovalDecision;
}

/**
 * An ask card's quote line: what the ask covers, and whether it still covers
 * what is on screen (issue #432).
 *
 * A version number counts text versions (#740 D1), so the ask's own write
 * and the comments after it leave `currentOrdinal` where it was: a number
 * that moved means the text changed. `textChanged` is the prose verdict from
 * the pinned markers-stripped `contentHash`; it outranks a history list that
 * has not caught up yet. The branch table is the spec's (#740 D4):
 *
 *   no number,  text changed            The whole document — its text has changed since this was asked.
 *   no number,  otherwise               The whole document, as it stands now.
 *   vN, number unmoved, hash unchanged  Asked on vN — the text hasn't changed since.
 *   vN, number unmoved, hash changed    Asked on vN — the text has changed since.
 *   vN, number moved                    Asked on vN — the document is now on vM.
 */
export function askQuoteLine(
  ordinal: number | null,
  currentOrdinal: number | null,
  textChanged: boolean | null
): string {
  const moved = ordinal !== null && currentOrdinal !== null && currentOrdinal !== ordinal;
  if (ordinal === null) {
    return textChanged === true
      ? "The whole document — its text has changed since this was asked."
      : "The whole document, as it stands now.";
  }
  if (moved) return `Asked on v${ordinal} — the document is now on v${currentOrdinal}.`;
  return textChanged === true
    ? `Asked on v${ordinal} — the text has changed since.`
    : `Asked on v${ordinal} — the text hasn't changed since.`;
}

export type SignoffActionStartOutcome = { ok: true } | { ok: false };

export function SignoffAsks(props: {
  /** Open `approval_request` markers, in document order. Already filtered by
   *  the caller, which reads the same marker list the header does. */
  openRequests: Annotation[];
  /** Picker candidates, derived by the caller. Humans only — approving is a
   *  human act (ADR-016 §1), so the caller drops agents before we see them. */
  participants?: PrincipalRef[];
  /** Who is signed in — decides whether a card says "you", and therefore
   *  whether it carries a decide arm at all. */
  self?: CurrentPrincipal | null;
  /** The document's version history, used only to number the ask's version. */
  history?: { versions: readonly NumberedVersion[]; complete: boolean };
  /** The document's current versionId, so the confirming step can name what is
   *  being decided. */
  currentVersionId?: string;
  /**
   * The document's current markers-stripped `contentHash`, as the daemon
   * reported it (issue #432). THE staleness authority for an ask, exactly as
   * for a decision: every marker write — the ask's own included — captures a
   * new version, so "the version moved" is not "the text changed". Absent or
   * "", the card falls back to comparing ordinals, the pre-#432 behavior.
   */
  contentHash?: string;
  /** Send the requests. Absent hides the ask affordance entirely — an ask is a
   *  `comment`-rated write, so a view-only grantee is offered none. */
  onAsk?: (args: {
    requestees: PrincipalRef[];
    note?: string;
    dueDate?: string;
    /** Phase 4: "Who decides", sent on every request; absent = anyone who can. */
    requires?: MarkerRequirement;
  }) => void;
  /** State of the last send. Absent behaves as idle. */
  requestState?: SignoffRequestOpState;
  /** Record the decision. Absent hides every decide arm. `pin` is present
   *  only when the reviewer reached the decision through the card's compare
   *  (#741 D7) — the frozen base it showed. May resolve to whether the
   *  decision was SUBMITTED; `false` (no outcome will ever arrive) settles the
   *  pin and the latch here instead. */
  onDecide?: (decision: ApprovalDecision, note?: string, pin?: SignoffPin) => void | Promise<boolean>;
  /**
   * "See changes since vN" (#741 D3): the viewer's own stale decision, derived
   * ONCE in `document-view` and handed to the header controls too, so the two
   * entry points cannot name different bases. Absent or null ⇒ no entry.
   */
  seeChangesTarget?: SeeChangesTarget | null | undefined;
  /** The base fetch, generation-guarded by the host. */
  loadVersionContent?: LoadVersionContent | undefined;
  /** ONE fresh document read for the compare's frozen right side. */
  loadCurrentRead?: LoadCurrentRead | undefined;
  opState: ApprovalOpState;
  /** May the viewer record a decision? Defaults to true so a host that knows
   *  nothing about capability keeps the pre-#205 behavior. */
  canDecide?: boolean;
  /**
   * May the viewer approve BY GRANT — the capability half of `canDecide`,
   * without the addressee door folded in (issue #1484)? Decides whether the
   * picker lists the viewer as "Me": a self-addressed ask admits nobody by the
   * addressee right (#269), so it is only worth offering to someone whose own
   * grant will honour the Approve it brings. Defaults to false: a host that
   * does not say keeps the viewer off the list rather than offering an ask
   * nobody may be able to answer.
   */
  selfCanApprove?: boolean;
  /**
   * The document read was admitted by ROLE (the organization's auditor), not
   * by a grant — so a card that names the viewer says nothing can lift it,
   * rather than sending them to ask for access (issue #445).
   */
  roleAdmitted?: boolean;
  /** The clock every card renders its relative time from. Defaults to
   *  `Date.now()` at first render; a test should pass a fixed one. */
  now?: number;
  /**
   * `signoffDraftKey(ws, path)` for the document on screen — the key an unsent
   * composition is mirrored under, so collapsing the Comments panel does not
   * destroy it (invariant 6). Absent keeps the composition in component state
   * only, which is the right degradation for a host with no document identity
   * to key on (tests, the desktop shell).
   */
  docKey?: string;
  /**
   * Open the "Ask for sign-off" composer from OUTSIDE this block (epic #406).
   *
   * The ask moves to the document overflow menu, which lives in the header —
   * so the row there has to reach into a panel that may not even be mounted
   * yet. A NONCE rather than a boolean: the host bumps it, the composer opens,
   * and the host never has to reset anything (a boolean would latch the
   * composer open, or need a second callback to unlatch). Any new value > 0
   * opens it, including the very first render, because the usual sequence is
   * "overflow row → expand the Comments panel → this block mounts fresh with
   * the nonce already set".
   */
  openAskNonce?: number;
  /**
   * Labels (display name and address) of the document's PENDING grantees —
   * people it is shared with whose grant no account has claimed yet (issue
   * #471 D4, from `pendingGranteesFrom` over the owner-gated reviewer rows).
   * A typed name that matches one is told the truth — they have not opened the
   * document yet — instead of "doesn't match anyone with access". Absent or
   * empty (a non-owner, a local host) keeps every miss a miss.
   */
  pendingGrantees?: readonly PendingGrantee[];
  /**
   * The mentionables roster reported itself incomplete (issue #471 D3). The
   * re-send then demands an exact full-name match: a first name that matches
   * the one person we can see is no proof there is only one.
   */
  rosterPartial?: boolean;
  /**
   * May the viewer re-address someone ELSE's ask? The editor half of the
   * reassign right (issue #471 D5); the asker's half is read off the card.
   * Deliberately NOT `canDecide`, which also admits the addressee of some
   * other open request — that confers no right to cancel this one.
   */
  canEdit?: boolean;
  /**
   * The one-click re-send of a name-only ask to the account its name now
   * resolves to (issue #471 D5). Absent hides the button.
   */
  onResend?: (args: {
    markerId: string;
    requestee: PrincipalRef;
    note?: string;
    dueDate?: string;
    /**
     * The request's own `requires`, carried over: the re-send cancels the
     * original (`supersedes`), so dropping it would lift the requirement
     * without anyone choosing to.
     */
    requires?: MarkerRequirement;
  }) => void | Promise<void | SignoffActionStartOutcome>;
  /**
   * Issue #944 D4: close one open ask, asking nobody — the card's "Cancel
   * request". Offered to whoever holds the close right the server enforces:
   * the asker (read off the card) or `canEdit` (which includes the owner).
   * Never to the addressee, who answers rather than cancels. Absent hides
   * the button.
   */
  onCancel?: (args: { markerId: string }) => void | Promise<void | SignoffActionStartOutcome>;
  /**
   * Issue #944 D5: principal ids the host looked up and found no account for
   * (`unknownAccountIdsFrom` over the owner-gated reviewer rows). An ask
   * addressed to one reads "(unknown account)" and is re-sendable on the
   * #471 D5 rules. Absent or empty (a non-owner, a local host): every card
   * renders exactly as it did.
   */
  unknownAccountIds?: ReadonlySet<string>;
}): JSX.Element {
  const canDecide = props.canDecide ?? true;
  // One clock for every card's relative time, captured on first render and
  // held — the same pattern AnnotationChip uses, so an ask card and a comment
  // chip written in the same minute never read "now" and "1m" side by side.
  const nowFallbackRef = useRef<number | null>(null);
  if (nowFallbackRef.current === null) nowFallbackRef.current = Date.now();
  const now = props.now ?? nowFallbackRef.current;
  const requestState: SignoffRequestOpState = props.requestState ?? { status: "idle" };
  const isSelf = makeIsSelf(props.self ?? null);
  const isAddressee = makeIsAddressee(props.self ?? null);
  const posting = props.opState.status === "posting";
  const sending = requestState.status === "posting";

  // Seeded ONCE per mount from the remembered draft (useState initializer, not
  // an effect): an effect would render an empty composer first and overwrite a
  // keystroke that beat it.
  const docKey = props.docKey;
  const seeded = docKey !== undefined ? readSignoffDraft(docKey) : null;
  const [askOpen, setAskOpen] = useState(
    seeded !== null &&
      (seeded.picked.length > 0 ||
        seeded.otherName !== "" ||
        seeded.requestNote !== "" ||
        (seeded.dueDate ?? "") !== "")
  );
  const [picked, setPicked] = useState<string[]>(seeded !== null ? [...seeded.picked] : []);
  const [otherName, setOtherName] = useState(seeded?.otherName ?? "");
  const [requestNote, setRequestNote] = useState(seeded?.requestNote ?? "");
  // Issue #469: the optional due day, `YYYY-MM-DD` as a native date input
  // reports it ("" = none). Composed state like the note, so it is mirrored
  // and re-seeded with the rest of the draft.
  const [dueDate, setDueDate] = useState(seeded?.dueDate ?? "");
  // Phase 4: "Who decides" — not mirrored into the draft memory; a re-opened
  // composer starts from "Anyone who can", the default that sends nothing.
  const [requiresChoice, setRequiresChoice] = useState<RequiresChoice>("");
  /**
   * The card whose Review popover is open, or null.
   *
   * A MARKER ID, not a {marker, arm} pair as it was before #406: the arm is no
   * longer chosen by which button opened the step — `ReviewPopover` carries
   * both arms, so "which card" is the whole question. One viewer can still
   * hold two open asks (two people asked them), which is why it is an id and
   * not a boolean.
   */
  const [reviewing, setReviewing] = useState<string | null>(
    seeded?.decision != null ? seeded.decision.markerId : null
  );
  const [decisionNote, setDecisionNote] = useState(seeded?.decision?.note ?? "");
  /**
   * The card whose compare dialog is open (#741 D5), beside `reviewing`.
   * Opening it closes that card's popover; Close reopens it, note intact —
   * the note lives here, not in the popover.
   */
  const [comparing, setComparing] = useState<string | null>(null);
  const compareCardRef = useRef<string | null>(null);
  const compare = useSignoffCompare({
    loadVersionContent: props.loadVersionContent,
    loadCurrentRead: props.loadCurrentRead,
    onOpened: () => {
      setComparing(compareCardRef.current);
      setReviewing(null);
    },
  });
  const seeTarget = props.seeChangesTarget ?? null;
  const canCompare =
    seeTarget !== null && props.loadVersionContent !== undefined && props.loadCurrentRead !== undefined;
  // Neither a popover nor a dialog open: drop the in-flight load and the
  // failure line. The pin goes too on a dismissal, but NOT when the popover
  // closed because a decision was sent — a refused decision's retry must
  // still be checked against what was compared (D7). The outcome effect
  // settles it.
  const decidingRef = useRef(false);
  const compareResetLoad = compare.resetLoad;
  const compareClearPin = compare.clearPin;
  useEffect(() => {
    if (reviewing !== null || comparing !== null) return;
    compareResetLoad();
    if (!decidingRef.current) compareClearPin();
  }, [reviewing, comparing, compareResetLoad, compareClearPin]);
  function closeCompare(): void {
    const card = comparing;
    compare.close();
    setComparing(null);
    setReviewing(card);
  }
  // R2: my decision changed while the dialog is open.
  const liveCompareKey = targetKey(seeTarget);
  const openCompareKey = targetKey(compare.frozen?.target ?? null);
  useEffect(() => {
    if (comparing === null || openCompareKey === null) return;
    if (liveCompareKey !== openCompareKey) closeCompare();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCompareKey, openCompareKey, comparing]);
  /**
   * Cards whose re-send has been clicked (issue #471 D5). The button stays
   * disabled on them until the refreshed markers arrive — the superseded card
   * then leaves the open list (or, if its cancel failed, the duplicate guard
   * hides the button) — so a second click cannot race the first into a 409 or
   * a second ask. Only a FAILED re-send releases its card.
   */
  const [resending, setResending] = useState<ReadonlySet<string>>(() => new Set());
  const lastResendRef = useRef<string | null>(null);
  const [resendPreflightFailure, setResendPreflightFailure] = useState<string | null>(null);
  /**
   * Issue #944 D4: the card whose "Cancel request" confirmation is open, and
   * the cards whose cancel has been confirmed. A confirmed card keeps its
   * button disabled until the refreshed markers drop it from the open list —
   * the card leaves only when the close has landed, never optimistically.
   * Only a FAILED cancel releases it (and says why, on the card).
   */
  const [confirmingCancel, setConfirmingCancel] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(() => new Set());
  const [cancelPreflightFailure, setCancelPreflightFailure] = useState<string | null>(null);
  const idBase = useId();

  function releaseAfterPreflightFailure(action: "resend" | "cancel", markerId: string): void {
    if (action === "resend") {
      if (lastResendRef.current === markerId) lastResendRef.current = null;
      setResending((prev) => {
        const next = new Set(prev);
        next.delete(markerId);
        return next;
      });
      setResendPreflightFailure(markerId);
      return;
    }
    setCancelling((prev) => {
      const next = new Set(prev);
      next.delete(markerId);
      return next;
    });
    setCancelPreflightFailure(markerId);
  }

  function watchActionStart(
    action: "resend" | "cancel",
    markerId: string,
    started: void | Promise<void | SignoffActionStartOutcome>
  ): void {
    if (started === undefined) return;
    void started.then(
      (outcome) => {
        if (outcome?.ok === false) releaseAfterPreflightFailure(action, markerId);
      },
      () => releaseAfterPreflightFailure(action, markerId)
    );
  }

  // Mirror the composition on every change. Cheap (a Map set of one small
  // object) and deliberately unconditional: the alternative — writing only on
  // unmount — loses everything if the tab is closed mid-sentence, and React
  // gives no reliable unmount hook for that.
  useEffect(() => {
    if (docKey === undefined) return;
    rememberSignoffDraft(docKey, {
      picked,
      otherName,
      requestNote,
      dueDate,
      // The arm is not known until the reviewer presses one, so the stored
      // `decision` field records only WHICH CARD is being reviewed. Its value
      // is read back as an id and nothing else.
      // A card whose compare is open is still the card being reviewed.
      decision:
        (reviewing ?? comparing) === null
          ? null
          : { markerId: (reviewing ?? comparing)!, decision: "review", note: decisionNote },
    });
  }, [docKey, picked, otherName, requestNote, dueDate, reviewing, comparing, decisionNote]);

  // The overflow menu's "Ask for sign-off" row, arriving as a nonce. The ref
  // starts at 0 and is NOT seeded from the prop: on the real path this block
  // mounts fresh with the nonce already bumped, and seeding would make the
  // menu row do nothing at all. It only ever OPENS the composer — closing it
  // is the reader's, and within one mount a repeated nonce leaves a dismissed
  // composer closed.
  //
  // ACROSS a remount it cannot, and the fix is not here: a fresh mount with a
  // still-set nonce is exactly the sequence this prop exists to serve, so the
  // block has no way to tell "the row was just clicked" from "the row was
  // clicked, dismissed, and the panel has since been collapsed and reopened".
  // The HOST that owns the counter must zero it once it has been consumed —
  // otherwise re-expanding the Comments panel reopens a composer the reader
  // already dismissed.
  const openAskNonceRef = useRef(0);
  useEffect(() => {
    const nonce = props.openAskNonce ?? 0;
    if (nonce <= 0 || nonce === openAskNonceRef.current) return;
    openAskNonceRef.current = nonce;
    setAskOpen(true);
  }, [props.openAskNonce]);

  // Issue #1484: the asker is listed too, FIRST and labelled "Me". Approve is
  // drawn on demand only (#406), so with no open ask an owner had no way to
  // approve her own document; a self-addressed ask is that demand, and it
  // leaves the same record any other ask does. Offered only to a viewer whose
  // own grant can approve (`selfCanApprove`): the addressee door refuses a
  // self-made ask (#269), so for anyone else it would be an ask nobody can
  // answer. The self row keeps its real name — `resolveTypedRef` matches on
  // it (typing your own name resolves to you) and the request carries it —
  // only the rendered label says "Me".
  const selfCanApprove = props.selfCanApprove === true;
  const others = (props.participants ?? []).filter((p) => !isSelf(p));
  const selfRef = signoffSelfRef(props.self, props.participants ?? [], selfCanApprove);
  const candidates = selfRef !== null ? [selfRef, ...others] : others;
  const isSelfRow = (ref: PrincipalRef): boolean => selfRef !== null && ref === selfRef;
  const candidateKey = (ref: PrincipalRef): string =>
    ref.principalId !== undefined && ref.principalId !== ""
      ? `id:${ref.principalId}`
      : `name:${ref.name.toLowerCase()}`;

  const typedName = otherName.trim();
  // A name typed into the free-text row is a requestee in its own right — no
  // "Add" step, so a composer used only that way is one field and a button. It
  // is RESOLVED against the listed participants first (resolveTypedRef: "Raj"
  // → the listed "Raj Mehta", id and all), because a request that stays
  // `{name:"Raj"}` is a sticky note nobody's inbox can be sure is theirs
  // (issues #106, #210). An unmatched name stays name-only — a routing hint,
  // exactly like a mention's.
  // #1484: against the others first — "Dana" typed by Dana Lee means Dana
  // Park, not an ambiguity between the two — and against "Me" only for her
  // whole name or when nobody else answers (`typedSignoffPool`).
  const typedPool = typedSignoffPool(typedName, others, selfRef);
  const typedRef = resolveTypedRef(typedName, typedPool);
  // Deduped: checking "Dana" AND typing "Dana" is one person, not two markers
  // asking her twice. Same id-first rule the mention typeahead uses.
  const requestees: PrincipalRef[] = dedupePrincipalRefs([
    ...candidates.filter((c) => picked.includes(candidateKey(c)) && mentionableAvailability(c).assignable),
    ...(typedRef === null || !mentionableAvailability(typedRef).assignable ? [] : [typedRef]),
  ]);
  /**
   * Requestees the daemon's delivery tap will not be able to route (issue
   * #106): a ref with no principalId is a sticky note — a typed name that
   * matched nobody, matched ambiguously (`resolveTypedRef` returns a name-only
   * ref for both), or a checked participant that was itself derived name-only
   * from markers. The send is still allowed: the note remains a valid record of
   * the ask, and D2 keeps principalId a routing HINT, never a requirement.
   * What changes is that the sender is told, before sending, what the audit log
   * would otherwise say only to itself (`email.skipped` / request_unaddressed).
   */
  const unnotifiable = requestees.filter(
    (r) => r.principalId === undefined || r.principalId === ""
  );
  /**
   * ...and an id-less requestee is not always a stranger (issue #471 D4). A
   * name that matches a PENDING grantee — someone this document is shared
   * with whose invitation no account has claimed yet — has access; there is
   * just no account to address. Only claimed on evidence the host handed us
   * (`pendingGrantees`); without it, every id-less name stays a miss.
   */
  const pendingGrantees = props.pendingGrantees ?? [];
  const pendingUnnotifiable = unnotifiable.filter((r) =>
    nameMatchesPendingGrantee(r.name, pendingGrantees)
  );
  const missedCount = unnotifiable.length - pendingUnnotifiable.length;
  /**
   * ...but the two reasons a typed name stays id-less are NOT the same message.
   * "Raj" with two Rajs in the workspace matches too many people, not none, and
   * telling Dana it "doesn't match anyone with access" would be a confident
   * false sentence about the one case where the person she means is right there
   * in the list. Same warning slot, the true half of it, and the fix is a click
   * away.
   */
  const ambiguousTyped =
    typedName !== "" &&
    typedPool.filter(
      (c) => typeof c.name === "string" && nameAddressesDisplayName(typedName, c.name)
    ).length > 1;
  const unnotifiableMessage = ambiguousTyped
    ? // "No notification will be sent", not "they won't be notified": both
      // people answering to the name DO see the request in their inbox
      // (nameAddressesDisplayName's documented cost) — it is the email that is
      // skipped. The no-match copy keeps the stronger wording legitimately,
      // because there nobody sees it at all.
      `More than one person here answers to "${typedName}" — DraftMesh can't tell which, ` +
      "so no notification will be sent. Tick the person in the list instead."
    : [
        missedCount > 1
          ? "These names don't match anyone with access to this document — they won't be notified."
          : missedCount === 1
            ? "This name doesn't match anyone with access to this document — they won't be notified."
            : null,
        pendingUnnotifiable.length > 0 ? PENDING_GRANTEE_ASK_MESSAGE : null,
      ]
        .filter((line): line is string => line !== null)
        .join(" ");

  /**
   * Display names shared by more than one CANDIDATE row, lowercased. Two people
   * called "Raj" make a picker where neither row can be told from the other; a
   * short suffix of the principal id disambiguates them. Never an email —
   * mentionables answers display names only, by design.
   */
  const collidingNames = new Set<string>(
    candidates.map((c) => c.name.trim().toLowerCase()).filter((n, i, all) => all.indexOf(n) !== i)
  );
  /** Last 4 of the principal id, or null for an id-less row (nothing stable to show). */
  const rowSuffix = (ref: PrincipalRef): string | null =>
    collidingNames.has(ref.name.trim().toLowerCase()) &&
    ref.principalId !== undefined &&
    ref.principalId !== ""
      ? ref.principalId.slice(-4)
      : null;

  function submitRequests(): void {
    if (props.onAsk === undefined || requestees.length === 0) return;
    // "Only the addressee" needs exactly one requestee AT SEND TIME (a second
    // one ticked after choosing it sends no requirement).
    const requires = requiresToSend(requiresChoice, requestees);
    props.onAsk({
      requestees,
      ...(requires !== undefined ? { requires } : {}),
      ...(requestNote.trim() !== "" ? { note: requestNote.trim() } : {}),
      // A browser without a native date picker hands back whatever was typed;
      // only a real calendar day is sent (the daemon would refuse any other).
      ...(isCalendarDate(dueDate) ? { dueDate } : {}),
    });
    // The composer closes but the composed selection is NOT cleared here — the
    // outcome is not known yet, and marker-op-store's binding invariant
    // ("composed text is NEVER discarded") applies to a list of people just as
    // much as to comment text. The effect below clears it only on a clean
    // send, and re-seeds it from who still needs asking otherwise.
    setAskOpen(false);
  }

  const handledRequestStateRef = useRef<SignoffRequestOpState | null>(null);
  useEffect(() => {
    if (handledRequestStateRef.current === requestState) return;
    handledRequestStateRef.current = requestState;
    // A card's Cancel request (issue #944 D4) shares this store too, and asks
    // nobody: the composition is untouched. A failure releases its card.
    const cancelled = cancelTargetOf(requestState);
    if (cancelled !== undefined) {
      if (requestState.status === "failed") {
        setCancelling((prev) => {
          const next = new Set(prev);
          next.delete(cancelled);
          return next;
        });
      }
      return;
    }
    // A card's re-send (issue #471 D5) shares this store but not this
    // composition: it must neither clear what the viewer has composed nor
    // re-seed and reopen the composer with the person it re-sent to.
    if (
      (requestState.status === "succeeded" ||
        requestState.status === "partial" ||
        requestState.status === "failed") &&
      requestState.resend === true
    ) {
      const last = lastResendRef.current;
      lastResendRef.current = null;
      if (requestState.status === "failed" && last !== null) {
        setResending((prev) => {
          const next = new Set(prev);
          next.delete(last);
          return next;
        });
      }
      return;
    }
    if (requestState.status === "succeeded") {
      setPicked([]);
      setOtherName("");
      setRequestNote("");
      setDueDate("");
      setRequiresChoice("");
      // The asks landed and the document holds them now; a remembered copy
      // would re-seed a composer for people who have already been asked.
      // `partial` and `failed` below deliberately do NOT forget — they are
      // exactly the outcomes the composition is re-seeded from.
      if (docKey !== undefined) forgetSignoffDraft(docKey);
      return;
    }
    if (requestState.status === "partial") {
      // Re-seed with EXACTLY the people who still need asking — retrying the
      // whole original list would ask the ones who succeeded a second time.
      const failedKeys = requestState.failed.map(candidateKey);
      setPicked(candidates.filter((c) => failedKeys.includes(candidateKey(c))).map(candidateKey));
      // A failed requestee the picker cannot offer came from the free-text
      // row; put it back there rather than losing the name.
      const freeText = requestState.failed.find(
        (f) => !candidates.some((c) => candidateKey(c) === candidateKey(f))
      );
      setOtherName(freeText?.name ?? "");
      setAskOpen(true);
      return;
    }
    if (requestState.status === "failed") {
      // Nothing landed: the composition stands as typed, reopened for a retry.
      setAskOpen(true);
    }
    // Keyed on the outcome object ONLY. The store hands back a stable object
    // per transition, so this fires once per outcome; `candidates` is read
    // from the same render and must not retrigger it.
  }, [requestState]);

  /**
   * The card + arm of the decision last sent, so a failure can reopen the step
   * on the card it came from. `ApprovalOpState` carries only {ws, path,
   * decision} — enough for the one-panel toolbar, not enough here.
   */
  const lastDecisionRef = useRef<ConfirmTarget | null>(null);
  /** Bumped per recordDecision and per compare open, so a late "never
   *  submitted" report from an earlier decision cannot settle a newer one or
   *  clear a newer compare's pin. */
  const decideGenRef = useRef(0);

  function recordDecision(markerId: string, decision: ApprovalDecision, note?: string): void {
    if (props.onDecide === undefined) return;
    lastDecisionRef.current = { markerId, decision };
    // The pin is read BEFORE the popover closes (closing resets the compare),
    // and only when this card's compare produced it.
    const pin = compareCardRef.current === markerId ? compare.pin : null;
    decidingRef.current = true;
    // The popover closes; the note is NOT cleared here — the outcome is not
    // known yet. The effect below clears it on success and reopens the popover
    // with it on a failure, exactly as the composer treats its own list.
    setReviewing(null);
    const text = note === undefined || note.trim() === "" ? undefined : note.trim();
    const gen = ++decideGenRef.current;
    let sent: void | Promise<boolean>;
    if (pin !== null) sent = props.onDecide(decision, text, pin);
    else if (text === undefined) sent = props.onDecide(decision);
    else sent = props.onDecide(decision, text);
    if (!(sent instanceof Promise)) return;
    // A decision that never submitted gets no outcome, so nothing would ever
    // consume the latch or settle the pin: a later decision made without the
    // compare would inherit this one's frozen base (#741). Settle both here.
    const abandon = (): void => {
      if (decideGenRef.current !== gen) return;
      decidingRef.current = false;
      lastDecisionRef.current = null;
      compareClearPin();
    };
    sent.then((submitted) => {
      if (!submitted) abandon();
    }, abandon);
  }

  // The right can end while the panel is open — the admitting request is
  // answered or cancelled by someone else, the grant is lowered. The pending
  // step must not outlive it and reopen, unasked and with its old sentence,
  // should the right come back. The note is kept: it is composed text.
  useEffect(() => {
    if (!canDecide) {
      setReviewing(null);
      setComparing(null);
    }
  }, [canDecide]);

  const handledOpStateRef = useRef<ApprovalOpState | null>(null);
  useEffect(() => {
    if (handledOpStateRef.current === props.opState) return;
    handledOpStateRef.current = props.opState;
    // WHOSE OP IS THIS? The decision store is SHARED with the toolbar's own
    // Approve, and `ApprovalOpState` carries only {ws, path, decision} — it
    // cannot say which surface sent it. Without this latch a toolbar approval
    // that failed would reopen the confirming step on a card the reviewer
    // never touched, carrying a note composed for something else, and its
    // Confirm would record that note (issue #333 verify round 1, the same
    // defect in mirror image on the toolbar side). The latch is set only by
    // this block's own confirmDecision and consumed exactly once here.
    // ...but ONLY an OUTCOME consumes it. `submit` sets {status:"posting"}
    // synchronously, before its first await, so the very next object this
    // effect sees after a Confirm is the posting one — consuming the latch
    // there strands every real outcome that follows, which silently undid both
    // halves of this handler (the note never cleared on success, the step never
    // reopened on failure). Verify round 2.
    if (
      props.opState.status !== "succeeded" &&
      props.opState.status !== "failed" &&
      props.opState.status !== "content-changed"
    ) {
      return;
    }
    const last = lastDecisionRef.current;
    lastDecisionRef.current = null;
    if (last === null) return;
    decidingRef.current = false;
    if (props.opState.status === "succeeded") {
      setDecisionNote("");
      setReviewing(null);
      // The pinned decision landed: nothing is "after compare" any more.
      compareClearPin();
      return;
    }
    // Refused: the pin is kept for the retry (D7).
    if (props.opState.status === "failed" || props.opState.status === "content-changed") {
      // Nothing landed: the composed note stands as typed, reopened on the
      // card it was composed on, for the reviewer's next move.
      if (decisionNote.trim() !== "") setReviewing(last.markerId);
    }
    // Keyed on the outcome object only, like the request effect above: the
    // store hands back a stable object per transition, so this fires once per
    // outcome; `decisionNote` is read from the same render and must not
    // retrigger it.
  }, [props.opState]);

  const buttonClasses =
    "rounded border border-zinc-300 bg-white px-3 py-1 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50";
  /** The card's ONE primary — 28px, the board's small filled button. */
  const primaryClasses =
    "inline-flex h-7 items-center rounded-lg border border-accent bg-accent px-3 text-[13px] font-semibold text-white transition-colors hover:bg-accent-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 disabled:cursor-not-allowed disabled:opacity-50";

  // The version the confirming step names — the CURRENT read's, numbered by
  // the same rule the badges use. Distinct from a card's own "· v{n}", which
  // numbers the version the ask was made ON.
  const currentOrdinal = currentVersionOrdinal(
    props.history?.versions ?? [],
    props.history?.complete === true,
    props.currentVersionId
  );

  // Every hook above runs unconditionally; only the OUTPUT is suppressed.
  //
  // Epic #406: the block is DEMAND-GATED. It used to render for anyone who
  // merely *could* ask — a "Sign-off" heading and an "Ask for sign-off" button
  // over a document nobody has been asked about, on every visit, for every
  // editor. The ask verb now lives in the header's overflow menu, which is
  // where a thing you might do belongs; this block is for things that are
  // actually owed. So: open asks, or the composer that overflow row opened.
  //
  // An OUTCOME still speaks even with nothing open and the composer dismissed:
  // a `succeeded` send that announced itself nowhere is the #333 verify-round-1
  // defect in a new costume, and `partial` is the one that must never be
  // silent.
  // A cancel's outcome is not an ask's: it speaks on its card (#944 D4), and
  // a landed cancel that leaves nothing open must not hold up an empty block.
  const cancelOutcome = cancelTargetOf(requestState) !== undefined;
  const hasAskOutcome =
    !cancelOutcome &&
    (requestState.status === "partial" ||
      requestState.status === "failed" ||
      requestState.status === "succeeded");
  if (props.openRequests.length === 0 && !askOpen && !hasAskOutcome) return <></>;

  return (
    <section
      data-dm-signoff-asks
      aria-label="Sign-off"
      className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/40 p-3"
    >
      <h3 className="dm-section-label text-blue-800">Sign-off</h3>

      {props.onAsk !== undefined && askOpen ? (
        <div
          data-dm-signoff-picker
          className="flex flex-col gap-2 rounded border border-zinc-300 bg-white p-3 text-sm shadow-sm"
        >
          <span className="text-xs font-medium text-zinc-500">Ask someone to sign off</span>
          {candidates.map((c) => {
            const key = candidateKey(c);
            const suffix = rowSuffix(c);
            return (
              <label key={key} className="flex items-center gap-2 text-sm text-zinc-700">
                <input
                  type="checkbox"
                  disabled={!mentionableAvailability(c).assignable}
                  checked={picked.includes(key) && mentionableAvailability(c).assignable}
                  onChange={(e) =>
                    setPicked((prev) =>
                      e.target.checked ? [...prev, key] : prev.filter((k) => k !== key)
                    )
                  }
                />
                {isSelfRow(c) ? (
                  // #1484: "Me", with the name kept beside it so the row is
                  // findable by name and reads unambiguously to a screen reader.
                  <span data-dm-signoff-candidate-self>
                    Me <span className="text-zinc-500">({c.name})</span>
                  </span>
                ) : (
                  <span>{c.name}</span>
                )}
                {mentionableAvailability(c).suspended ? <span className="text-xs text-amber-800">Suspended</span> : null}
                <AuthorKindBadge principalId={c.principalId} principalKind={c.principalKind} />
                {suffix !== null ? (
                  <span data-dm-signoff-candidate-suffix className="font-mono text-xs text-zinc-500">
                    ·{suffix}
                  </span>
                ) : null}
              </label>
            );
          })}
          <input
            type="text"
            data-dm-signoff-other-name
            aria-label="Someone else's name"
            placeholder="Someone else's name"
            value={otherName}
            onChange={(e) => setOtherName(e.target.value)}
            className="rounded border border-zinc-300 px-2 py-1 text-sm"
          />
          <input
            type="text"
            data-dm-signoff-note
            aria-label="What should they look at?"
            placeholder="What should they look at? (optional)"
            value={requestNote}
            onChange={(e) => setRequestNote(e.target.value)}
            className="rounded border border-zinc-300 px-2 py-1 text-sm"
          />
          {/* Issue #469: optional due day. Display only — it orders Home and
              marks the card overdue; nothing reminds or escalates on it. */}
          <label className="flex items-center gap-2 text-xs text-zinc-500">
            <span>Due by (optional)</span>
            <input
              type="date"
              data-dm-signoff-due-date
              aria-label="Due by (optional)"
              value={dueDate}
              min={localDateKey(now)}
              onChange={(e) => setDueDate(e.target.value)}
              className="rounded border border-zinc-300 px-2 py-1 text-sm text-zinc-700"
            />
          </label>
          <RequiresSelect
            value={requiresChoice}
            onChange={setRequiresChoice}
            addressees={requestees}
            disabled={sending}
          />
          {unnotifiable.length > 0 ? (
            // Shown BEFORE the send, inside the open composer, and deliberately
            // NOT wired into the button's disabled state — this warns, it does
            // not refuse.
            <span
              role="status"
              aria-live="polite"
              data-dm-signoff-unnotifiable
              className="text-xs text-amber-700"
            >
              {unnotifiableMessage}
            </span>
          ) : null}
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-dm-signoff-send
              disabled={requestees.length === 0 || sending}
              onClick={submitRequests}
              className={buttonClasses}
            >
              Send request
            </button>
            {/* The composer's only dismissal. It used to be the "Ask for
                sign-off" button toggling itself shut; that button left for the
                header's overflow menu (#406), and a surface opened from
                somewhere else still has to be closeable from here. The
                composition is NOT cleared — it is mirrored into
                signoff-draft-memory and re-seeded on the next open, which is
                invariant 6 applied to a dismissal instead of a failure. */}
            <button
              type="button"
              data-dm-signoff-ask-cancel
              onClick={() => setAskOpen(false)}
              className={buttonClasses}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {/* Issue #469: asks with a due date first, earliest (overdue) first;
          undated asks keep document order after them. */}
      {sortByDueDate(props.openRequests, requestDueDate).map((r) => {
        const payload = r.payload as ApprovalRequestPayload;
        const assignee = r.assignedTo;
        // An assignee-less request cannot exist through any write door here
        // (the engine refuses one), but a hand-authored marker can carry none —
        // name the ask without inventing a target.
        // Issue #433: "you" only where the viewer can actually answer. By id
        // is the door's own rule (`makeIsAddressee`). A name-only match counts
        // only for a viewer who may decide anyway (`canDecide` — their own
        // grant; the header's F2 arm, so card and header agree), because
        // their decision is recorded and closes the ask. Anyone else named by
        // a typed name is refused by the decide-right with `not_addressee`,
        // so the card names the addressee as not linked to an account rather
        // than telling them it is theirs.
        const mine =
          assignee !== undefined &&
          (isAddressee(assignee) || (canDecide && isSelf(assignee)));
        // Issue #944 D5: the host proved the addressee's id is no account.
        // Never on the viewer's own card — an id that names them is one the
        // host knows them by.
        const accountUnknown =
          assignee !== undefined && !mine && isUnknownAccountAddressee(assignee, props.unknownAccountIds);
        const askedByViewer = r.principalId !== undefined && r.principalId !== "" &&
          isSelf({ name: "", principalId: r.principalId });
        const who =
          assignee === undefined
            ? "someone"
            : mine
              ? // #1484: an ask the viewer addressed to herself.
                askedByViewer
                ? "yourself"
                : "you"
              : addresseeLabelWithEvidence(assignee, accountUnknown);
        const unlinked = assignee !== undefined && isUnlinkedAddressee(assignee);
        // Issue #471 D5: the one-click re-send. Offered to whoever holds the
        // reassign right (the asker, or an editor), when the ask's name now
        // resolves to exactly one listed person with an account. Never when
        // an open ask already names that account — a re-send whose cancel
        // failed would otherwise offer to ask them a third time. Issue #944
        // D5: an addressee the host proved is no account is re-sendable on
        // exactly the same rules.
        const proposed =
          (unlinked || accountUnknown) &&
          !mine &&
          (askedByViewer || props.canEdit === true) &&
          props.onResend !== undefined
            ? resendTarget(assignee, candidates, {
                exclude: isAddressee,
                exactOnly: props.rosterPartial === true,
                accountUnknown,
              })
            : null;
        // Issue #944 D4: Cancel request, for whoever holds the close right —
        // the asker, or an editor (the owner included). Never the addressee:
        // they answer, they don't cancel. A commenter who is neither is
        // offered nothing. #1484: an ask the viewer addressed to HERSELF is
        // still hers to withdraw — she is its asker as well as its addressee.
        const canCancel =
          props.onCancel !== undefined &&
          (askedByViewer || (!mine && props.canEdit === true));
        const confirmingHere = canCancel && confirmingCancel === r.id;
        const cancelFailure =
          requestState.status === "failed" && requestState.cancels === r.id ? requestState.failure : null;
        const resendSaveFailed = resendPreflightFailure === r.id;
        const cancelSaveFailed = cancelPreflightFailure === r.id;
        const resendTo =
          proposed !== null && mentionableAvailability(proposed).assignable &&
          !props.openRequests.some((o) => o.id !== r.id && askAlreadyNames(o.assignedTo, proposed))
            ? proposed
            : null;
        const hintId = `${idBase}-unlinked-${r.id}`;
        const ordinal = approvalVersionOrdinal(
          props.history?.versions ?? [],
          props.history?.complete === true,
          payload.versionId
        );
        // Has the PROSE moved since the ask? Judged on the pinned
        // markers-stripped hash, never on the version ordinal (issue #432):
        // the ask's own marker write, and every comment after it, capture new
        // versions without changing a word. null = no hash to judge by.
        const pinnedHash = typeof payload.contentHash === "string" ? payload.contentHash : "";
        const liveHash = props.contentHash ?? "";
        const textChanged = pinnedHash !== "" && liveHash !== "" ? pinnedHash !== liveHash : null;
        const note = payload.note !== undefined && payload.note !== "" ? payload.note : null;
        // Issue #469: the due line. Every card here is an OPEN ask, so the
        // overdue state applies as-is.
        const due = requestDueDate(r);
        // The decide arm appears ONLY on the card the viewer is named on
        // (spec D6/AC6). `mine` is resolved by id through makeIsAddressee —
        // the addressee decide-right's own predicate (issue #433).
        const canAnswer = canDecide && props.onDecide !== undefined && mine;
        // Issue #445: a card that NAMES the viewer — by account, or by a typed
        // name matching theirs — but carries no decide control must say why
        // and what to do next, not render blank. Home's "Review…" deep-links
        // straight here. The class comes from the door's own rule, so the
        // remedy is the real one (a re-send for a name-only ask, never an
        // edit-access grant it does not need).
        const block =
          !canAnswer && props.onDecide !== undefined && !canDecide
            ? decideBlockForAsk(r, props.self ?? null, { roleAdmitted: props.roleAdmitted === true })
            : null;
        const reviewingHere = canAnswer && reviewing === r.id;
        const rel = formatRelativeTime(r.timestamp, now);
        const relTitle = absoluteTimeTitle(r.timestamp);
        const asker = authorLabel(r.author);
        return (
          <div
            key={r.id}
            data-dm-signoff-ask-card
            data-dm-signoff-ask-mine={mine ? "true" : "false"}
            // `relative` is the popover's anchor: ReviewPopover positions
            // itself absolutely under the element it hangs from, so the card
            // must be the containing block or the step lands under the panel.
            className={
              "relative space-y-1.5 rounded-lg border p-2.5 text-sm " +
              (mine
                ? "border-sky-300 bg-sky-50 text-sky-900"
                : "border-zinc-200 bg-white text-zinc-700")
            }
          >
            {/* HEADLINE — the chip's anatomy, in the chip's two rows (#651):
                avatar, bold name and agent badge on row one; the verb phrase
                and the relative time (right) under the name on row two. Only
                the name may truncate — the verb phrase names who was asked,
                and wraps rather than being cut. */}
            <div className="flex items-start gap-1.5 text-xs">
              <span
                aria-hidden="true"
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-[10px] font-semibold text-zinc-600"
              >
                {chipInitials(r.author)}
              </span>
              <div className="min-w-0 flex-1">
                <p className="flex min-h-6 items-center gap-1.5">
                  <span
                    data-dm-signoff-ask-asker
                    className={"min-w-0 truncate " + (mine ? "font-semibold" : "font-medium")}
                    title={asker}
                  >
                    {asker}
                  </span>
                  {r.principalKind === "agent" || isGuestPrincipalId(r.principalId) ? (
                    <AuthorKindBadge principalId={r.principalId} principalKind={r.principalKind} />
                  ) : null}
                </p>
                <p className="flex flex-wrap items-baseline gap-x-1.5 leading-4">
                  <span
                    data-dm-signoff-ask-verb
                    {...(accountUnknown ? { "data-dm-signoff-ask-unknown-account": "" } : {})}
                    className="text-zinc-500"
                    title={accountUnknown ? UNKNOWN_ACCOUNT_HINT : `asked ${who} to sign off`}
                  >
                    {`asked ${who} to sign off`}
                  </span>
                  <HumanDecisionBadge marker={r} />
                  {rel !== "" ? (
                    <span
                      data-dm-signoff-ask-time
                      title={relTitle !== "" ? relTitle : undefined}
                      className="ml-auto shrink-0 tabular-nums text-zinc-400"
                    >
                      {rel}
                    </span>
                  ) : null}
                </p>
              </div>
            </div>

            {/* QUOTE — a sign-off has no anchored span; what it covers is the
                whole document at one version, so that is what the quote line
                says. The ordinal is omitted rather than guessed when the
                loaded history cannot number the version. */}
            <p
              // Always present, so the quote line has one stable hook whether
              // or not the loaded history can number the version; the value is
              // "" exactly when it cannot.
              data-dm-signoff-request-version={ordinal === null ? "" : String(ordinal)}
              data-dm-signoff-request-text-changed={
                textChanged === null ? "" : textChanged ? "true" : "false"
              }
              className="border-l-2 border-zinc-300 pl-2 text-xs leading-snug text-zinc-600"
            >
              {askQuoteLine(ordinal, currentOrdinal, textChanged)}
            </p>

            {due !== null ? (
              <p
                data-dm-signoff-request-due={dueState(due, now)}
                className={
                  "text-xs font-medium leading-snug " +
                  (dueState(due, now) === "overdue"
                    ? "text-red-700"
                    : dueState(due, now) === "due-today"
                      ? "text-amber-700"
                      : "text-zinc-600")
                }
              >
                {dueDateLabel(due, now)}
              </p>
            ) : null}

            {/* The requester's own note is the BODY of the card — the thing
                they actually want read. */}
            {note !== null ? (
              <p data-dm-signoff-request-note className="text-xs leading-snug text-zinc-700">
                {note}
              </p>
            ) : null}

            {block !== null ? (
              <p
                data-dm-signoff-ask-blocked={block.kind}
                role="note"
                className="text-xs leading-snug text-amber-800"
              >
                {decideBlockSentence(block)}
              </p>
            ) : null}

            {unlinked && !mine && (askedByViewer || canDecide) && block === null ? (
              <p
                id={hintId}
                data-dm-signoff-ask-unlinked-hint
                className="text-xs leading-snug text-amber-700"
              >
                {resendTo !== null ? UNLINKED_ADDRESSEE_RESEND_HINT : UNLINKED_ADDRESSEE_HINT}
              </p>
            ) : null}
            {resendTo !== null && block === null && props.onResend !== undefined ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-dm-signoff-resend={r.id}
                  disabled={sending || resending.has(r.id)}
                  title={resendTitle(resendTo, "signoff")}
                  aria-describedby={
                    unlinked && !mine && (askedByViewer || canDecide) ? hintId : undefined
                  }
                  onClick={() => {
                    if (resending.has(r.id)) return;
                    lastResendRef.current = r.id;
                    setResendPreflightFailure(null);
                    setResending((prev) => new Set(prev).add(r.id));
                    const requires = normalizeRequirement(r.requires);
                    const started = props.onResend?.({
                      markerId: r.id,
                      requestee: resendTo,
                      ...(note !== null ? { note } : {}),
                      ...(due !== null ? { dueDate: due } : {}),
                      ...(requires !== undefined ? { requires } : {}),
                    });
                    watchActionStart("resend", r.id, started);
                  }}
                  className={buttonClasses}
                >
                  {resendLabel(resendTo)}
                </button>
                {resendSaveFailed ? (
                  <p role="alert" data-dm-signoff-resend-save-failed={r.id} className="text-xs font-medium text-red-700">
                    We couldn't save your changes, so the sign-off request wasn't re-sent. Your changes are still here. Try again.
                  </p>
                ) : null}
              </div>
            ) : null}

            {/* Issue #944 D4: Cancel request, behind one inline confirmation.
                It removes nothing itself — the card leaves when the refreshed
                markers no longer hold the request open. */}
            {canCancel && !confirmingHere ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-dm-signoff-cancel={r.id}
                  disabled={sending || cancelling.has(r.id)}
                  onClick={() => setConfirmingCancel(r.id)}
                  className={buttonClasses}
                >
                  Cancel request
                </button>
              </div>
            ) : null}
            {confirmingHere ? (
              <div
                role="group"
                aria-label="Cancel this sign-off request"
                data-dm-signoff-cancel-confirm={r.id}
                className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-zinc-700"
              >
                <span>Cancel this sign-off request? Nobody is notified.</span>
                <button
                  type="button"
                  data-dm-signoff-cancel-yes={r.id}
                  disabled={sending || cancelling.has(r.id)}
                  onClick={() => {
                    if (cancelling.has(r.id)) return;
                    setConfirmingCancel(null);
                    setCancelPreflightFailure(null);
                    setCancelling((prev) => new Set(prev).add(r.id));
                    const started = props.onCancel?.({ markerId: r.id });
                    watchActionStart("cancel", r.id, started);
                  }}
                  className={buttonClasses}
                >
                  Cancel request
                </button>
                <button
                  type="button"
                  data-dm-signoff-cancel-keep={r.id}
                  onClick={() => setConfirmingCancel(null)}
                  className={buttonClasses}
                >
                  Keep it
                </button>
              </div>
            ) : null}
            {cancelSaveFailed ? (
              <p role="alert" data-dm-signoff-cancel-save-failed={r.id} className="text-xs font-medium text-red-700">
                We couldn't save your changes, so the sign-off request wasn't cancelled. Your changes are still here. Try again.
              </p>
            ) : cancelFailure !== null ? (
              <p role="alert" data-dm-signoff-cancel-failed={r.id} className="text-xs font-medium text-red-700">
                {approvalFailureMessage(cancelFailure, "cancel")}
              </p>
            ) : null}

            {/* ONE primary, and only where a decision is owed. A card naming
                somebody else is information, not a control — it says who is
                being waited on and nothing more. */}
            {canAnswer ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-dm-signoff-review-button={r.id}
                  disabled={posting}
                  aria-expanded={reviewingHere}
                  onClick={() => setReviewing((open) => (open === r.id ? null : r.id))}
                  className={primaryClasses}
                >
                  {currentOrdinal === null ? "Review…" : `Review v${currentOrdinal}…`}
                </button>
              </div>
            ) : null}

            {reviewingHere ? (
              <ReviewPopover
                // The card is narrower than the header's 360px popover; span
                // it rather than overflow the inspector's scroll container.
                fit="anchor"
                owed={{
                  kind: "asked",
                  request: r,
                  requester: r.author ?? null,
                  ...(askedByViewer ? { selfAsked: true } : {}),
                }}
                currentOrdinal={currentOrdinal}
                approvedOrdinal={seeTarget?.sinceOrdinal ?? null}
                selfEditedOrdinal={textEditedOrdinal(
                  props.history?.versions ?? [],
                  props.history?.complete === true,
                  null,
                  selfPrincipalIdSet(props.self ?? null)
                )}
                seeChanges={
                  canCompare && seeTarget !== null
                    ? {
                        label: seeChangesLabel(seeTarget.sinceOrdinal),
                        onOpen: () => {
                          compareCardRef.current = r.id;
                          // Supersedes a decision still flushing (see decideGenRef).
                          decideGenRef.current += 1;
                          compare.open(seeTarget);
                        },
                      }
                    : undefined
                }
                seeChangesFailure={compareCardRef.current === r.id ? compare.failure : null}
                note={decisionNote}
                onNoteChange={setDecisionNote}
                onDecide={(decision, decisionText) =>
                  recordDecision(r.id, decision, decisionText)
                }
                onClose={() => setReviewing(null)}
                opState={props.opState}
              />
            ) : null}
            {comparing === r.id && compare.frozen !== null ? (
              <SignoffCompareDialog
                frozen={compare.frozen}
                liveTarget={seeTarget}
                contentHash={props.contentHash ?? ""}
                history={props.history}
                loading={compare.loading}
                failure={compare.failure}
                onCompareAgain={compare.compareAgain}
                onClose={closeCompare}
              />
            ) : null}
          </div>
        );
      })}

      {/* `partial` is NOT a success and must never be worded as one: it names
          who was actually asked and who still needs asking, because the author
          would otherwise wait on a review nobody was told about. It is the
          more dangerous of the two outcomes precisely because it half-worked —
          HEAD moved, the composer re-seeded, and a card for the person who WAS
          asked is rendering right above this line. */}
      {requestState.status === "partial" ? (
        <span
          role="status"
          aria-live="polite"
          data-dm-signoff-request-partial
          className="text-sm text-amber-700"
        >
          {`Asked ${requestState.succeeded.map((r) => r.name).join(", ")}. Couldn't ask ${requestState.failed
            .map((r) => r.name)
            .join(", ")} — try again for them.`}
        </span>
      ) : null}
      {/* Nothing was asked of anyone. `role="alert"` (assertive by definition —
          no aria-live beside it, which would contradict it) and font-medium:
          a refused ask is not a hiccup. The wording comes from
          approvalFailureMessage, which is the piece that stops promising
          "Try again" on a 403 (#205). */}
      {requestState.status === "failed" && !cancelOutcome ? (
        <span
          role="alert"
          data-dm-signoff-request-failed
          className="text-sm font-medium text-red-700"
        >
          {approvalFailureMessage(requestState.failure, "request")}
        </span>
      ) : null}
      {/* The ask's success is announced here rather than in the toolbar's live
          region, which now only speaks for decisions.

          Mounted ONLY when there is something to say, unlike the toolbar's
          always-present region. An empty live region is invisible to sighted
          readers but not to `getByRole("status")`, and this block renders
          inside the Comments panel — so a permanently-mounted one would put a
          second status region in a panel whose empty state ("No comments yet")
          is itself a status. Same insert-with-content pattern as the alert
          above it. */}
      {/* Issue #471 D5: a re-send whose new ask landed but whose cancel of
          the old name-only request did not. Half-worked, like `partial`, and
          worded as such — the old request is still open on the document. */}
      {requestState.status === "succeeded" && requestState.cancelFailed === true ? (
        <span
          role="status"
          aria-live="polite"
          data-dm-signoff-resend-cancel-failed
          className="text-sm text-amber-700"
        >
          {`Sent to ${
            requestState.sentTo !== undefined && requestState.sentTo !== ""
              ? requestState.sentTo
              : "them"
          }, but the earlier name-only request couldn't be closed and is still open.`}
        </span>
      ) : requestState.status === "succeeded" ? (
        <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {cancelOutcome
            ? "Sign-off request cancelled"
            : requestState.resend === true
              ? "Sign-off re-sent"
              : "Sign-off requested"}
        </span>
      ) : null}
    </section>
  );
}

/**
 * The request a store state is cancelling, or undefined when the state is an
 * ask's (issue #944 D4). Only `posting`, `succeeded` and `failed` carry it.
 */
function cancelTargetOf(state: SignoffRequestOpState): string | undefined {
  return state.status === "posting" || state.status === "succeeded" || state.status === "failed"
    ? state.cancels
    : undefined;
}
