// ---------------------------------------------------------------------------
// The ADDRESSEE decide-right (ADR-008 Amendment 2026-09-06 §A.2), narrowed.
//
// "May this caller record a decision on this document because someone asked
// them to?" used to have three shipped answers (issue #274): the daemon door
// admitted the addressee of an open request by the inbox's name-matching
// rule, the desktop rendered Approve on the same rule without saying why,
// and the phone gated on capability alone and told the one person who COULD
// decide to go and ask for edit access. This module is the ONE answer. The
// server store (apps/server/src/docs/addressee-approval-store.ts), the
// desktop Approve control and the phone's sign-off route all call it, so a
// surface can no longer offer a decision the door refuses, or refuse one the
// door records.
//
// The narrowing, against §A.2 as amended on 2026-09-06 ("the addressee of an
// open sign-off request may answer it whatever they hold"):
//
//   1. THE ADDRESSEE MUST BE RESOLVED. The request's `assignedTo` has to carry
//      a principalId that names the caller. A name-only addressee — the
//      sticky note that says "Raj" (issue #106) — stays a valid ask for
//      display and notification, and sending one is still never refused, but
//      it confers no right: the product already told the sender at send time
//      that the name matched nobody with access, and `nameAddressesDisplayName`
//      would otherwise hand the decide-right to every principal in reach whose
//      display name contains that word. The markers query, the inbox and
//      `computeApproval`'s request auto-close keep the looser rule on purpose
//      (a request shown as "asked you" must still close when you answer); only
//      the DECIDE path is strict.
//
//   2. THE ASK MUST BE SOMEONE ELSE'S (issue #269). A request the caller
//      created themselves does not admit them — otherwise a comment-only
//      holder could ask themselves for sign-off and answer it, minting a
//      verified approval on a document they cannot edit. Since #226 an
//      `approval_request`'s `principalId` reliably names its creator (the
//      marker route only forwards a wire stamp that names the caller
//      themselves), so the creator test is an id comparison. A request with
//      NO creator stamp admits nobody: the record cannot say it was not the
//      caller's own.
//
// The caller is a SET of ids, not one, because a host may know the same
// person by more than one: on the cloud host a browser session stamps its
// writes with the WorkOS user id, while the picker's roster (mentionables)
// hands out the principal ROW id, and signoff-origins.ts already treats the
// two as one tenant membership. A request addressed by either id is addressed
// to this caller, and a request CREATED under either id is the caller's own.
//
// The cloud host is the one host that passes an alias, and it passes it to
// EVERY reader at once: the door (cloud-doc-access hands the row id to the
// addressee store), the desktop and the phone (`GET /v1/identity` carries
// the row id as `aliases`, and the three web call sites forward it), the
// markers query's "me" and `computeApproval`'s auto-close (the backend
// store widens the session principal with the same set — `MatchPrincipal`).
// Widening one reader without the others is the state issue #289 was opened
// on: the door admitting a decision the desktop hides, and the ask staying
// open after it. A host that adds an id has to add it in all of those places
// or in none.
// ---------------------------------------------------------------------------

/** The marker fields the predicate reads — a structural subset of Annotation. */
export interface DecideRightMarker {
  type: string;
  id: string;
  status: string;
  /** The creator's stamp. */
  principalId?: string;
  assignedTo?: { name?: string; principalId?: string };
  /**
   * The ENVELOPE's structured mentions (issue #449). Reply mentions are
   * deliberately not part of this shape: anyone at `comment` can add a reply,
   * so a reply mention could be self-minted to make its author a "party".
   */
  mentions?: ReadonlyArray<{
    name?: string;
    principalId?: string;
    principalKind?: string;
    groupId?: string;
  }>;
}

export interface DecideRightCaller {
  /** The id the host stamps this caller's own writes with. */
  principalId: string;
  /**
   * Every OTHER id the same person is known by on this host (see the header).
   * Empty and absent are the same thing.
   */
  aliases?: readonly string[];
}

export interface AddresseeDecideRight {
  allowed: boolean;
  /** The open request that admits the caller, or null when none does. */
  requestId: string | null;
}

/** The non-empty ids the caller answers to. */
function callerIds(caller: DecideRightCaller): Set<string> {
  const ids = new Set<string>();
  for (const id of [caller.principalId, ...(caller.aliases ?? [])]) {
    if (typeof id === "string" && id !== "") ids.add(id);
  }
  return ids;
}

/**
 * Does `ref` name `caller` BY ID — the addressee half of every right in this
 * module? A name-only ref names nobody here, however well the name matches.
 *
 * Exported so the surfaces that SAY "assigned to you" / "asked you to sign
 * off" (issue #433) read the same predicate the door reads, instead of the
 * looser display-name rule: a claim of "you" on an ask the door will refuse
 * with `not_addressee` is a surface lying about its own record.
 */
export function refNamesCaller(
  ref: { principalId?: string } | null | undefined,
  caller: DecideRightCaller
): boolean {
  if (ref === null || ref === undefined || typeof ref !== "object") return false;
  const id = ref.principalId;
  if (typeof id !== "string" || id === "") return false;
  return callerIds(caller).has(id);
}

/**
 * Is `ref` a PERSON named without an account behind it — no principal id and
 * no group id (issue #433)? Such an addressee is shown and notified by name,
 * but no right in this module can ever admit them: the ask has to be re-sent
 * to the person's account before they can answer it.
 */
export function isUnlinkedAddressee(
  ref:
    | { name?: string; principalId?: string; principalKind?: string; groupId?: string }
    | null
    | undefined
): boolean {
  if (ref === null || ref === undefined || typeof ref !== "object") return false;
  // An agent is not a person with an account to link; its routing is the
  // registry's business, not this label's.
  if (ref.principalKind === "agent") return false;
  const hasId = typeof ref.principalId === "string" && ref.principalId !== "";
  const hasGroup = typeof ref.groupId === "string" && ref.groupId !== "";
  return !hasId && !hasGroup;
}

/**
 * Is `marker` an open sign-off request that admits `caller` — addressed to
 * them by id, and created by someone else? See the header for both halves.
 */
export function requestAdmitsCaller(marker: DecideRightMarker, caller: DecideRightCaller): boolean {
  if (marker.type !== "approval_request" || marker.status !== "open") return false;
  const ids = callerIds(caller);
  if (ids.size === 0) return false;
  if (!refNamesCaller(marker.assignedTo, caller)) return false;
  const creator = marker.principalId;
  if (typeof creator !== "string" || creator === "" || ids.has(creator)) return false;
  return true;
}

/**
 * May `caller` record a decision on the document `markers` came from, on the
 * strength of an open sign-off request alone? Capability is not consulted
 * here — a caller who holds `edit` never needs this right, and the surfaces
 * OR the two.
 */
export function addresseeDecideRight(
  markers: readonly DecideRightMarker[],
  caller: DecideRightCaller
): AddresseeDecideRight {
  for (const marker of markers) {
    if (requestAdmitsCaller(marker, caller)) return { allowed: true, requestId: marker.id };
  }
  return { allowed: false, requestId: null };
}

// ---------------------------------------------------------------------------
// The CLOSE-right on an addressed thread (issue #290) — the same rule,
// generalised from `approval_request` to `question` and `comment`.
//
// "Dana asked Raj, and what she'll see is her question closed by a machine":
// at `comment`, anyone who could reach the document could resolve a marker a
// human had addressed to somebody else. The parties to an addressed thread
// are its creator and its resolved addressee, and closing it is theirs — or
// an `edit` holder's, which is the capability rule that lifts this one (the
// store seam ORs the two, as the sign-off surfaces do for the decide-right).
//
// The two halves from `requestAdmitsCaller` carry over unchanged:
//
//   - the addressee must be RESOLVED (`assignedTo.principalId`); a name-only
//     addressee is a sticky note and admits nobody by name;
//   - the creator test is an id comparison on the marker's own stamp.
//
// and one differs: the CREATOR is admitted here, not excluded. #269 excluded
// the creator from the DECIDE-right because a self-sent request would mint a
// verified approval; closing your own question mints nothing.
//
// MENTIONS ADDRESS A THREAD TOO (issue #449). "Dana asks Raj and Priya to
// confirm" is the same ask whether Dana used the assignee picker or typed
// @Raj @Priya, and #290 only covered the first: an agent at `suggest` could
// close a comment that merely mentioned the people it was put to. So a
// comment, question or sign-off request whose ENVELOPE `mentions` names a
// human other than its creator is addressed as well, and a person it
// mentions BY ID is a party to it exactly as its resolved assignee is. The
// same two halves carry over: a name-only or group mention makes the thread
// addressed but admits nobody by name or by group (the host vouches for no
// group membership here), and only the envelope counts — a REPLY mention is
// written by whoever replies, so it could otherwise be self-minted into a
// right. A mention of an AGENT (`principalKind: "agent"`) does not address
// the thread to a human, and one that names the creator is their own ask;
// neither gates anybody else.
//
// What is NOT gated is as deliberate as what is: an UNADDRESSED marker keeps
// the plain `comment` rule (an unassigned question is exactly the one an
// agent is meant to answer), a reply is commentary rather than closing, and a
// REOPEN restores attention rather than removing it. The gate is on the act
// that takes an ask off somebody's plate.
// ---------------------------------------------------------------------------

/** The marker types whose close is owned by the thread's parties. */
const CLOSE_GATED_TYPES: ReadonlySet<string> = new Set(["comment", "question", "approval_request"]);

/**
 * Is `marker` an ADDRESSED thread whose close the parties' rule governs? True
 * for a comment, question or sign-off request that carries `assignedTo` at
 * all — by id or by name — or whose envelope mentions another human (#449). A name-only addressee still makes the thread
 * addressed (it then admits only its creator, or an `edit` holder), because
 * the sender's intent was to hand it to someone.
 */
export function isAddressedThread(marker: DecideRightMarker): boolean {
  if (!CLOSE_GATED_TYPES.has(marker.type)) return false;
  return marker.assignedTo !== undefined || mentionsAnotherHuman(marker);
}

/**
 * Does the marker's ENVELOPE mention a human other than its creator (issue
 * #449)? A group mention counts (it names people, just not by id); an agent
 * mention and a mention of the creator's own id do not.
 */
function mentionsAnotherHuman(marker: DecideRightMarker): boolean {
  const creator = marker.principalId;
  for (const ref of marker.mentions ?? []) {
    if (ref.principalKind === "agent") continue;
    const id = ref.principalId;
    if (typeof id === "string" && id !== "" && id === creator) continue;
    return true;
  }
  return false;
}

/**
 * May `caller` CLOSE `marker` on the strength of being a party to it — its
 * creator, the person it is addressed to by id, or (issue #449) a person its
 * envelope mentions by id? Capability is not
 * consulted here: an `edit` holder never needs this right, and the store
 * seam ORs the two. Answers true for anything the rule does not govern (an
 * unaddressed marker, a suggestion, an approval), so a caller can only be
 * refused by this predicate on a thread that was actually addressed.
 */
export function closeRightAdmitsCaller(marker: DecideRightMarker, caller: DecideRightCaller): boolean {
  if (!isAddressedThread(marker)) return true;
  const ids = callerIds(caller);
  if (ids.size === 0) return false;
  const creator = marker.principalId;
  if (typeof creator === "string" && creator !== "" && ids.has(creator)) return true;
  const addressee = marker.assignedTo?.principalId;
  if (typeof addressee === "string" && addressee !== "" && ids.has(addressee)) return true;
  // Issue #449: a person the envelope mentions BY ID is a party too. Name-only
  // and group refs carry no id and so admit nobody here.
  for (const ref of marker.mentions ?? []) {
    const id = ref.principalId;
    if (typeof id === "string" && id !== "" && ids.has(id)) return true;
  }
  return false;
}
