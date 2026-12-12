// The document header's sign-off controls (epic #406, Phase 0+1).
//
// THE WHOLE POINT OF THIS UNIT: a decision control is drawn on DEMAND, never
// on permission. `ApprovalControls` drew **Approve** for everyone whose grant
// reached it — which is most readers of most documents, none of whom were
// being asked for anything. `headerSignoffState` names the two real demands
// (an open ask that admits the viewer; the viewer's own approval gone stale),
// and this component draws a primary button for exactly those two and for
// nothing else. An editor with no open ask and no stale approval sees the
// state chip, or nothing at all.
//
// What the header shows, left to right:
//
//   [ Approved · v41 ]   [ Review v41… ]
//     └ the DOCUMENT's standing, for everyone, whether or not they are owed
//       anything. Clicking it opens the RECORD — who decided what, on which
//       version, with what note.
//                         └ the viewer's own demand. Drawn only when one
//                           exists, and only on the reading surfaces (view /
//                           suggest): in Edit and Code the header hands the
//                           verb to its overflow, which bumps
//                           `openReviewNonce` to open this same popover.
//
// Nothing here is 48px-row chrome that grows: both popovers are absolutely
// positioned inside the one wrapper this component owns, so the header's
// height is a constant whatever state the document is in. The wrapper is also
// what "outside" means for outside-click dismissal — which is why that
// listener lives here and not in either popover.
//
// THE OP STATE IS SHARED with the Comments panel's ask cards (document-view
// hands both surfaces the same store) and `ApprovalOpState` cannot say which
// surface sent it. The `sentByMe` latch — set only by this component's own
// decide(), consumed exactly once, and only by an OUTCOME — is ported
// unchanged from `approval-controls.tsx`, where both halves of it were bought
// with a verify round each (#333 rounds 1 and 2).

import { useEffect, useRef, useState, type JSX } from "react";
import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";
import { isGuestPrincipalId, signoffStanding, standingApprovals } from "@draftmesh/contracts";
import type { ApprovalDecision, ApprovalOpState } from "../workspaces/approval-op-store";
import {
  approvalVersionOrdinal,
  textEditedOrdinal,
  type NumberedVersion,
} from "../workspaces/approval-version-ordinal";
import { sameTextOrdinalsByHash } from "@draftmesh/engine/history/same-text";
import { makeIsSelf, selfPrincipalIdSet } from "../workspaces/signoff-identity";
import type { CurrentPrincipal } from "../workspaces/identity-store";
import type { DocMode } from "./doc-mode-memory";
import {
  headerSignoffState,
  reviewLabel,
  type SignoffChip,
} from "./header-signoff-state";
import { ApprovalRecordPopover, type ApprovalRecordEntry } from "./approval-record-popover";
import { ReviewPopover, approvalVersionIdOf, seeChangesLabel } from "./review-popover";
import {
  SignoffCompareDialog,
  targetKey,
  useSignoffCompare,
  type LoadCurrentRead,
  type LoadVersionContent,
  type SeeChangesTarget,
  type SignoffPin,
} from "./signoff-compare";
import { AlertIcon, CheckIcon, ClockIcon } from "./doc-header-icons";

export { reviewLabel } from "./header-signoff-state";

/**
 * The chip's words, as the board prints them (`STATE_CHIPS`).
 *
 * The version is appended only when the history can number it — "Approved ·
 * vundefined" is worse than "Approved". "Changes requested" carries no version
 * at all: what it reports is that somebody wants something changed, and
 * pinning that to a version number invites the reader to think it has been
 * answered by a later one.
 */
export function signoffChipLabel(chip: SignoffChip): string {
  if (chip.kind === "changes") return "Changes requested";
  // #741 D11: the weakest signature rides beside the aggregate, never in
  // place of it — one departed co-signer must not repaint the document.
  const outdated = (chip.outdated?.length ?? 0) > 0 ? ` · ${chip.outdated?.length} outdated` : "";
  // #887 D10: a Reviewer-seat approval is recorded, never "Approved" — the
  // document awaits an author. Carries no version for the same reason
  // "Changes requested" does not: it is not a standing approval of one.
  if (chip.kind === "reviewed") return `Reviewed · awaiting an author${outdated}`;
  const head =
    chip.kind === "outdated"
      ? chip.reviewer === true
        ? "Reviewed (outdated)"
        : "Approved (outdated)"
      : "Approved";
  return `${chip.ordinal === null ? head : `${head} · v${chip.ordinal}`}${outdated}`;
}

/**
 * #741 D11: who the chip's "· N outdated" counts, one sentence each — "Grace
 * Okafor's approval of v18 is out of date." — for the chip's accessible name
 * and `title`. `null` when it counts nobody.
 */
export function signoffChipOutdatedTitle(chip: SignoffChip): string | null {
  if (chip.outdated === undefined || chip.outdated.length === 0) return null;
  return chip.outdated
    .map((o) => {
      const who = o.by === null || o.by === "" ? "Someone" : o.external ? `${o.by} (external)` : o.by;
      const of = o.ordinal === null ? "" : ` of v${o.ordinal}`;
      return `${who}'s approval${of} is out of date.`;
    })
    .join(" ");
}

const CHIP_COLORS: Record<SignoffChip["kind"], string> = {
  // The board's chip-g / chip-a, in the palette apps/web already uses.
  approved: "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100",
  // Recorded, not yet standing: the neutral family, so it never reads as the
  // green "Approved" at a glance.
  reviewed: "border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100",
  outdated: "border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100",
  changes: "border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100",
};

const CHIP_CLASS =
  "inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

/** The compact (L3, #759) chip: a 24x24 icon button. Same element, same
 *  colours; only the box and the content change. */
const CHIP_COMPACT_CLASS =
  "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border p-0 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

/** "Reviewed" (#887 D10) — an eye: looked at and recorded, not approved. Local
 *  to this file, same contract as `doc-header-icons` (stroke 1.5, decorative). */
function ReviewedIcon(props: { className?: string }): JSX.Element {
  return (
    <svg
      aria-hidden
      fill="none"
      viewBox="0 0 24 24"
      strokeWidth={1.5}
      stroke="currentColor"
      className={props.className ?? "h-4 w-4"}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M2.25 12s3.5-6.75 9.75-6.75S21.75 12 21.75 12 18.25 18.75 12 18.75 2.25 12 2.25 12Z"
      />
      <circle cx="12" cy="12" r="2.75" />
    </svg>
  );
}

/** One glyph per kind, so the compact chip never conveys its state by colour
 *  alone — `outdated` and `changes` share the amber family. */
function chipIcon(kind: SignoffChip["kind"]): JSX.Element {
  if (kind === "approved") return <CheckIcon className="h-3.5 w-3.5" />;
  if (kind === "reviewed") return <ReviewedIcon className="h-3.5 w-3.5" />;
  if (kind === "outdated") return <ClockIcon className="h-3.5 w-3.5" />;
  return <AlertIcon className="h-3.5 w-3.5" />;
}

const REVIEW_BUTTON_CLASS =
  "inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-accent bg-accent px-3.5 text-[13px] font-semibold text-white transition-colors hover:bg-accent-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400";

export interface DocSignoffControlsProps {
  markers: readonly Annotation[];
  /** The document's markers-stripped hash. `""` = nothing to compare against. */
  contentHash: string;
  self: CurrentPrincipal | null;
  /** May the viewer record a decision at all? Gates the STALE demand only. */
  canDecide: boolean;
  /** The strict door predicate the caller computed with `addresseeDecideRight`. */
  askedToDecide: boolean;
  /** The viewer is admitted by the ask, not by their grant (#274). */
  admittedAsAddressee?: boolean;
  history?: { versions: readonly NumberedVersion[]; complete: boolean } | null;
  currentVersionId?: string | null;
  opState: ApprovalOpState;
  /** Record the decision. `pin` is present only when the reviewer reached the
   *  decision through the compare (#741 D7): the frozen base it showed.
   *
   *  May resolve to whether the decision was actually SUBMITTED. `false` means
   *  it never reached the store (the pre-submit flush refused, or there was
   *  nothing to pin it to), so no outcome will ever arrive to settle the pin
   *  and the latches — this component settles them itself instead. */
  onDecide: (decision: ApprovalDecision, note?: string, pin?: SignoffPin) => void | Promise<boolean>;
  mode: DocMode;
  /**
   * Changes whenever the surrounding surface wants every popover shut — a
   * document switch, a panel change. A string rather than a boolean so the
   * caller can hand over whatever identity it already has.
   */
  dismissKey: string;
  /** Bumped by the header's overflow row while in Edit mode, where the header
   *  draws no primary button. A change to a NEW POSITIVE value opens review. */
  openReviewNonce?: number;
  onViewApprovedVersion?: (versionId: string) => void;
  viewVersionFailed?: boolean;
  /**
   * ADR-008 Amendment §B: approval stamps that are NOT an internal member's,
   * as the cloud host reports them. A guest stamp is external by its `gl_`
   * shape regardless. Absent ⇒ nothing external (the local daemon's truth).
   */
  externalDeciders?: readonly string[];
  /** Injectable clock for deterministic relative ages. */
  now?: number;
  /**
   * The chip wants an ordinal and the loaded history cannot supply one — ask
   * the host to page the rest in. Called ONCE PER versionId, so a host that
   * re-renders on the resulting load does not loop.
   */
  onNeedHistory?: () => void;
  /**
   * The header's L3 fold (#759): draw the chip as a 24x24 icon button whose
   * glyph differs per kind, with the full chip words on `aria-label` and
   * `title`. The SAME button element renders either way, so toggling this
   * never remounts the component — an open popover and a typed Review note
   * survive the fold.
   */
  compact?: boolean;
  /**
   * "See changes since vN" (#741 D3/D4): the viewer's own stale decision and
   * its exact pinned base, derived ONCE in `document-view` and handed to both
   * this component and the inspector's ask cards. Absent or null ⇒ no entry.
   */
  seeChangesTarget?: SeeChangesTarget | null | undefined;
  /** The base fetch (the decision's own versionId), generation-guarded by the host. */
  loadVersionContent?: LoadVersionContent | undefined;
  /** ONE fresh document read for the frozen right side. */
  loadCurrentRead?: LoadCurrentRead | undefined;
}

/** `compare` remembers which popover opened it — Close goes back there. */
type Overlay = "none" | "review" | "record" | "compare";

export function DocSignoffControls(props: DocSignoffControlsProps): JSX.Element | null {
  const now = props.now ?? Date.now();
  const externalDeciders = props.externalDeciders ?? [];

  const state = headerSignoffState({
    markers: props.markers,
    contentHash: props.contentHash,
    self: props.self,
    canDecide: props.canDecide,
    askedToDecide: props.askedToDecide,
    history: props.history ?? null,
    currentVersionId: props.currentVersionId ?? null,
    externalDeciders,
  });
  const label = reviewLabel(state);

  const [overlay, setOverlay] = useState<Overlay>("none");
  const [note, setNote] = useState("");
  const wrapperRef = useRef<HTMLSpanElement | null>(null);

  // --- the compare (#741 D5–D7) --------------------------------------------
  const compareFromRef = useRef<"review" | "record">("review");
  const compare = useSignoffCompare({
    loadVersionContent: props.loadVersionContent,
    loadCurrentRead: props.loadCurrentRead,
    onOpened: () => setOverlay("compare"),
  });
  const target = props.seeChangesTarget ?? null;
  const canCompare =
    target !== null && props.loadVersionContent !== undefined && props.loadCurrentRead !== undefined;
  function openCompare(from: "review" | "record"): void {
    if (target === null) return;
    compareFromRef.current = from;
    // A fresh compare supersedes any decision still flushing: its late
    // "never submitted" report must not clear the pin this compare sets.
    decideGenRef.current += 1;
    compare.open(target);
  }
  /** Back to the popover the dialog came from — unless that popover's demand
   *  ended meanwhile, in which case there is nothing to go back to. */
  function returnFromCompare(): void {
    compare.close();
    const from = compareFromRef.current;
    setOverlay(from === "review" && state.reviewOwed === null ? "none" : from);
  }
  const closeCompare = returnFromCompare;
  // Leaving every popover drops the in-flight load and the failure line. The
  // PIN goes too on a dismissal — a later decision reached some other way is
  // not "after compare" — but NOT when the popover closed because a decision
  // was sent: a refused decision reopens the popover, and its retry must still
  // be checked against what was compared (D7). The outcome effect below
  // settles the pin once the decision lands.
  const decidingRef = useRef(false);
  const compareResetLoad = compare.resetLoad;
  const compareClearPin = compare.clearPin;
  useEffect(() => {
    if (overlay !== "none") return;
    compareResetLoad();
    if (!decidingRef.current) compareClearPin();
  }, [overlay, compareResetLoad, compareClearPin]);
  // R2: my decision changed (superseded, re-stamped, or no longer stale) while
  // the dialog is open — the comparison is of a record that is gone.
  const liveKey = targetKey(target);
  const openKey = targetKey(compare.frozen?.target ?? null);
  useEffect(() => {
    if (overlay !== "compare" || openKey === null) return;
    if (liveKey !== openKey) returnFromCompare();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveKey, openKey, overlay]);

  // --- dismissal -----------------------------------------------------------
  // `dismissKey` FIRST, so a header that bumps the nonce in the same commit as
  // a key change still opens the popover it just asked for.
  const lastDismissRef = useRef(props.dismissKey);
  useEffect(() => {
    if (lastDismissRef.current === props.dismissKey) return;
    lastDismissRef.current = props.dismissKey;
    setOverlay("none");
  }, [props.dismissKey]);

  const lastNonceRef = useRef(props.openReviewNonce ?? 0);
  useEffect(() => {
    const nonce = props.openReviewNonce ?? 0;
    if (nonce <= 0 || nonce === lastNonceRef.current) return;
    lastNonceRef.current = nonce;
    // Never open an empty decision panel: with nothing owed there is no
    // sentence for it to lead with.
    if (state.reviewOwed !== null) setOverlay("review");
    // The owed state is read from this same render; a later change to it must
    // not re-fire the nonce.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.openReviewNonce]);

  // The demand can end while the panel is open — the admitting request is
  // answered or cancelled by someone else, the grant is lowered, the decision
  // lands. The panel must not outlive it. (Ported from approval-controls'
  // "drops a pending confirming step when the right ends"; the note is KEPT,
  // it is composed text.)
  const reviewOwed = state.reviewOwed;
  useEffect(() => {
    if (reviewOwed === null) setOverlay((o) => (o === "review" ? "none" : o));
  }, [reviewOwed]);

  // Outside click. `mousedown`, not `click`, so a drag that ends outside does
  // not count; bound on the document because the popovers are the only things
  // this component draws that can be "outside" of.
  useEffect(() => {
    // The compare dialog is portalled to <body> and owns its own backdrop
    // dismissal; a click inside it is not "outside" this control.
    if (overlay === "none" || overlay === "compare") return;
    function onDown(e: MouseEvent): void {
      const wrapper = wrapperRef.current;
      if (wrapper === null) return;
      if (e.target instanceof Node && wrapper.contains(e.target)) return;
      setOverlay("none");
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [overlay]);

  // --- history prefetch ----------------------------------------------------
  // Once per versionId, and only while the ordinal is genuinely missing. The
  // ref is the whole guard: a host that re-renders when the fetch lands (with
  // the history still incomplete) must not ask again.
  const chipVersionId = state.chip?.versionId ?? null;
  const chipOrdinal = state.chip?.ordinal ?? null;
  const requestedHistoryRef = useRef<string | null>(null);
  const onNeedHistory = props.onNeedHistory;
  useEffect(() => {
    if (chipVersionId === null || chipOrdinal !== null) return;
    if (requestedHistoryRef.current === chipVersionId) return;
    requestedHistoryRef.current = chipVersionId;
    onNeedHistory?.();
  }, [chipVersionId, chipOrdinal, onNeedHistory]);

  // --- the decision --------------------------------------------------------
  /** Did THIS component send the decision the shared op state is reporting? */
  const sentByMeRef = useRef(false);
  const handledOpStateRef = useRef<ApprovalOpState | null>(null);
  useEffect(() => {
    if (handledOpStateRef.current === props.opState) return;
    handledOpStateRef.current = props.opState;
    // ONLY an OUTCOME consumes the latch. `submit` sets {status:"posting"}
    // synchronously, before its first await, so the very next object this
    // effect sees after a decision is the posting one — consuming the latch
    // there strands every real outcome that follows (#333 verify round 2).
    const status = props.opState.status;
    if (status !== "succeeded" && status !== "failed" && status !== "content-changed") return;
    const mine = sentByMeRef.current;
    sentByMeRef.current = false;
    // A decision made on an ask CARD must not reopen a panel here carrying a
    // note composed for something else (#333 verify round 1).
    if (!mine) return;
    decidingRef.current = false;
    if (status === "succeeded") {
      setNote("");
      setOverlay("none");
      // The pinned decision landed: nothing is "after compare" any more.
      compareClearPin();
      return;
    }
    // Refused: the pin is KEPT, so the retry is still checked against what
    // was compared — refused again until the reviewer looks again.
    // Nothing landed: the composed note stands as typed, and the popover is
    // the ONLY place the refusal copy can render — so it reopens whether or
    // not a note was typed.
    setOverlay("review");
    // Keyed on the outcome object only: the store hands back a stable object
    // per transition, so this fires once per outcome.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.opState]);

  /** Bumped per decide() and per compare open, so a late "never submitted"
   *  report from an earlier decision cannot settle a newer decision or clear
   *  a newer compare's pin. */
  const decideGenRef = useRef(0);
  function decide(decision: ApprovalDecision, text?: string): void {
    // Read the pin BEFORE closing: closing resets the compare.
    const pin = compare.pin;
    decidingRef.current = true;
    setOverlay("none");
    sentByMeRef.current = true;
    const gen = ++decideGenRef.current;
    let sent: void | Promise<boolean>;
    if (pin !== null) sent = props.onDecide(decision, text, pin);
    else if (text === undefined) sent = props.onDecide(decision);
    else sent = props.onDecide(decision, text);
    if (!(sent instanceof Promise)) return;
    // A decision that never submitted gets no outcome, so nothing would ever
    // consume the latch or settle the pin: a LATER decision made without the
    // compare would then inherit this one's frozen base (and the latch would
    // claim an ask card's outcome as ours). Settle both here.
    const abandon = (): void => {
      if (decideGenRef.current !== gen) return;
      decidingRef.current = false;
      sentByMeRef.current = false;
      compareClearPin();
    };
    sent.then((submitted) => {
      if (!submitted) abandon();
    }, abandon);
  }

  // --- the record ----------------------------------------------------------
  const isSelf = makeIsSelf(props.self);
  const payloadOf = (a: Annotation): ApprovalPayload => a.payload as ApprovalPayload;
  const isExternal = (a: Annotation): boolean =>
    isGuestPrincipalId(a.principalId) ||
    (a.principalId !== undefined && externalDeciders.includes(a.principalId));
  // contentHash "" means an older daemon gave us nothing to compare against —
  // don't accuse the record of being stale on no evidence.
  const isStale = (a: Annotation): boolean =>
    props.contentHash !== "" && payloadOf(a).contentHash !== props.contentHash;
  /** The ref is built ONLY when the marker carries a principalId, which is the
   *  branch where `refMatchesStamp` compares ids and never looks at a name: a
   *  display-name match must never claim someone else's signature as yours. */
  const decisionIsMine = (a: Annotation): boolean =>
    a.principalId !== undefined &&
    a.principalId !== "" &&
    isSelf({ name: a.author ?? "", principalId: a.principalId });
  const decidedAt = (a: Annotation): number => {
    const ms = Date.parse(a.timestamp ?? "");
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  };

  // ONE standing decision per reviewer (#276 D1/D3), ordered current-before-
  // stale, newest first within each (D4): the decision that still holds is the
  // one the eye should meet first. `sort` is stable, so equal-timestamp
  // decisions keep their document order.
  //
  // #741 D11: except the out-of-date approvals the chip counts, which come
  // first — the chip said "1 outdated", and the record opens on who.
  const chipCountsOutdated = state.chip?.outdated !== undefined;
  const rank = (a: Annotation): number =>
    !isStale(a) ? 1 : chipCountsOutdated && payloadOf(a).decision === "approved" ? 0 : 2;
  const approvals = [...standingApprovals([...props.markers])].sort((x, y) => {
    const order = rank(x) - rank(y);
    return order !== 0 ? order : decidedAt(y) - decidedAt(x);
  });
  const versions = props.history?.versions ?? [];
  const historyComplete = props.history?.complete === true;
  // #740 D13: every id form the viewer is known by, so their own row finds
  // their commits whichever form the host stamped. Another person's row
  // compares their stamp alone — this browser knows no aliases of theirs.
  const selfIds = selfPrincipalIdSet(props.self);
  const entries: ApprovalRecordEntry[] = approvals.map((a) => {
    const payload = payloadOf(a);
    const mine = decisionIsMine(a);
    const deciderIds: ReadonlySet<string> =
      a.principalId === undefined || a.principalId === ""
        ? new Set()
        : new Set([a.principalId, ...(mine ? selfIds : [])]);
    const versionId =
      typeof payload.versionId === "string" && payload.versionId !== "" ? payload.versionId : null;
    const note = payload.note !== undefined && payload.note !== "" ? payload.note : null;
    return {
      id: a.id,
      decision: payload.decision,
      external: isExternal(a),
      stale: isStale(a),
      // #887 D10.2: the cloud host's Reviewer-seat stamp, read from the file.
      reviewer: payload.seat === "reviewer",
      mine,
      author: a.author ?? null,
      principalId: a.principalId,
      principalKind: a.principalKind,
      // Phase 4: an agent's decision names whom it worked for.
      onBehalfOf: a.onBehalfOf ?? null,
      timestamp: a.timestamp ?? null,
      ordinal: approvalVersionOrdinal(versions, historyComplete, payload.versionId),
      alsoEdited: textEditedOrdinal(versions, historyComplete, payload.versionId, deciderIds) !== null,
      versionId,
      note,
    };
  });
  // #740 D9: equal pinned hashes among the standing decisions at DIFFERENT
  // numbers, which is how a return to an earlier wording is seen. Decisions
  // on one unchanged text already share a number (D1) and get no clause.
  // Compares the host's own stamps; the web hashes nothing (I3).
  const byHash = sameTextOrdinalsByHash(
    approvals.map((a, i) => ({ ordinal: entries[i]?.ordinal ?? null, contentHash: payloadOf(a).contentHash }))
  );
  entries.forEach((entry, i) => {
    entry.sameTextAs = byHash[i] ?? null;
  });
  // Fed STANDING decisions only (I6) — a superseded marker never counts.
  const standing = signoffStanding(
    entries.map((e) => ({
      decision: e.decision,
      external: e.external,
      stale: e.stale,
      reviewer: e.reviewer === true,
    }))
  );

  // #406 F7: the primary belongs to the READING surfaces.
  //
  // The relevance matrix gives "Review vN…" to view and suggest — the two
  // modes where the reader is looking at the prose as it stands, which is what
  // a decision is about. `mode !== "edit"` also drew it in CODE, over raw
  // markdown with its marker bytes visible, where the version on screen is not
  // a thing anyone reviews. Both authoring modes now hand the verb to the
  // header's overflow, which bumps `openReviewNonce` and opens this same
  // popover — so the act stays reachable and is never drawn twice.
  const showReviewButton =
    label !== null && (props.mode === "view" || props.mode === "suggest");

  // Nothing standing and nothing owed: the header draws no sign-off chrome at
  // all. Not "not approved" — that is a claim nobody made.
  if (state.chip === null && state.reviewOwed === null) return null;
  const chipOutdatedTitle = state.chip === null ? null : signoffChipOutdatedTitle(state.chip);
  const chipFullLabel =
    state.chip === null
      ? ""
      : [signoffChipLabel(state.chip), chipOutdatedTitle].filter((x) => x !== null).join(". ");

  // The since-ordinal comes from the shared target in BOTH arms when there is
  // one (#741 D3), so the headline and the entry link name the same number.
  const approvedOrdinal = target !== null
    ? target.sinceOrdinal
    : state.reviewOwed !== null && state.reviewOwed.kind === "stale"
      ? approvalVersionOrdinal(
          props.history?.versions ?? [],
          props.history?.complete === true,
          approvalVersionIdOf(state.reviewOwed.approval)
        )
      : null;

  return (
    <span
      ref={wrapperRef}
      data-dm-signoff-controls
      className="relative inline-flex items-center gap-2"
    >
      {state.chip !== null ? (
        <button
          type="button"
          data-dm-signoff-chip={state.chip.kind}
          data-dm-signoff-outdated={chipOutdatedTitle !== null ? state.chip.outdated?.length : undefined}
          aria-expanded={overlay === "record"}
          aria-haspopup="dialog"
          onClick={() => setOverlay((o) => (o === "record" ? "none" : "record"))}
          // One string for both, so a screen reader does not hear the
          // sentence twice (name, then description) and a compact chip's
          // hover still states the document before naming who.
          {...(props.compact === true || chipOutdatedTitle !== null
            ? { "aria-label": chipFullLabel, title: chipFullLabel }
            : {})}
          // #741 D11: the amber treatment whenever a signature is out of date,
          // though the words still say "Approved".
          className={`${props.compact === true ? CHIP_COMPACT_CLASS : CHIP_CLASS} ${CHIP_COLORS[chipOutdatedTitle !== null ? "outdated" : state.chip.kind]}`}
        >
          {props.compact === true
            ? chipIcon(chipOutdatedTitle !== null ? "outdated" : state.chip.kind)
            : signoffChipLabel(state.chip)}
        </button>
      ) : null}

      {showReviewButton ? (
        <button
          type="button"
          data-dm-signoff-review
          aria-expanded={overlay === "review"}
          aria-haspopup="dialog"
          onClick={() => setOverlay((o) => (o === "review" ? "none" : "review"))}
          className={REVIEW_BUTTON_CLASS}
        >
          {label}
        </button>
      ) : null}

      {overlay === "record" ? (
        <ApprovalRecordPopover
          entries={entries}
          standing={standing}
          now={now}
          onViewApprovedVersion={props.onViewApprovedVersion}
          viewVersionFailed={props.viewVersionFailed}
          seeChanges={
            canCompare && target !== null
              ? {
                  label: seeChangesLabel(target.sinceOrdinal),
                  markerId: target.markerId,
                  onOpen: () => openCompare("record"),
                }
              : undefined
          }
          seeChangesFailure={compareFromRef.current === "record" ? compare.failure : null}
          onClose={() => setOverlay("none")}
        />
      ) : null}

      {overlay === "review" && state.reviewOwed !== null ? (
        <ReviewPopover
          owed={state.reviewOwed}
          currentOrdinal={state.currentOrdinal}
          approvedOrdinal={approvedOrdinal}
          selfEditedOrdinal={textEditedOrdinal(versions, historyComplete, null, selfIds)}
          note={note}
          onNoteChange={setNote}
          onDecide={decide}
          onClose={() => setOverlay("none")}
          opState={props.opState}
          admittedAsAddressee={props.admittedAsAddressee}
          seeChanges={
            canCompare && target !== null
              ? { label: seeChangesLabel(target.sinceOrdinal), onOpen: () => openCompare("review") }
              : undefined
          }
          seeChangesFailure={compareFromRef.current === "review" ? compare.failure : null}
        />
      ) : null}

      {overlay === "compare" && compare.frozen !== null ? (
        <SignoffCompareDialog
          frozen={compare.frozen}
          liveTarget={target}
          contentHash={props.contentHash}
          history={props.history}
          loading={compare.loading}
          failure={compare.failure}
          onCompareAgain={compare.compareAgain}
          onClose={closeCompare}
        />
      ) : null}

      {/* The op state is SHARED with the ask cards, which announce nothing of
          their own, so this is the only place a decision made on a card is
          read out. */}
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {props.opState.status === "succeeded"
          ? props.opState.decision === "approved"
            ? "Approval recorded"
            : "Changes requested"
          : ""}
      </span>
    </span>
  );
}
