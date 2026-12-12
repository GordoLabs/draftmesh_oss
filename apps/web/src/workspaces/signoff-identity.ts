// "Is this sign-off addressed to me?" — ONE rule, shared by every surface that
// asks (spec signoff-via-comment-design, invariant 5).
//
// `refMatchesStamp` is the matcher `computeApproval` uses to decide which open
// requests a decision closes. Lifted out of approval-controls.tsx so the
// toolbar and the Comments-panel cards read the SAME rule rather than two
// copies that drift: the drift is user-visible, because a card that says
// "asked you" and then does not close when you answer is a surface lying about
// its own record.

import type { Annotation, PrincipalRef, ReviewerStatusRow } from "@draftmesh/contracts";
import { isGuestPrincipalId } from "@draftmesh/contracts";
import { nameAddressesDisplayName, refMatchesStamp } from "@draftmesh/engine/docs/principal-match";
import { isUnlinkedAddressee, refNamesCaller } from "@draftmesh/engine/docs/addressee-decide-right";
import { principalIds, type CurrentPrincipal } from "./identity-store";
import type { DecideBlock } from "./approval-failure-message";
import { dedupePrincipalRefs, resolveTypedRef } from "./mentions";

/**
 * Builds the "does this ref name the signed-in user?" predicate.
 *
 * The stamp carries every id the host knows the person by (`principalIds`
 * folds in the aliases — issue #274) plus the display name, which is the whole
 * set `refMatchesStamp` compares against.
 *
 * With no identity loaded the predicate is constantly false: better to name
 * the assignee than to claim an ask is yours on no evidence.
 */
export function makeIsSelf(self: CurrentPrincipal | null): (ref: PrincipalRef) => boolean {
  const selfStamp =
    self !== null ? { ...principalIds(self), displayName: self.displayName } : null;
  return (ref: PrincipalRef): boolean =>
    selfStamp !== null && refMatchesStamp(ref, selfStamp);
}

/**
 * Every id the signed-in user is known by — `principalId` plus the aliases
 * (#274) — as a set, for an exact-id question asked of a list rather than of
 * one ref (#740 D13: "did I change this text?"). Empty with no identity.
 */
export function selfPrincipalIdSet(self: CurrentPrincipal | null): ReadonlySet<string> {
  if (self === null) return new Set();
  const ids = principalIds(self);
  return new Set([ids.principalId, ...(ids.aliases ?? [])].filter((id) => id !== ""));
}

/**
 * Builds the "is this ask ADDRESSED to the signed-in user?" predicate — the
 * one every surface that says "assigned to you" / "asked you to sign off"
 * reads (issue #433).
 *
 * It is the door's rule, not `makeIsSelf`'s: the ref must carry a principal id
 * the host knows this person by (`principalIds` folds in the aliases). A
 * name-only addressee — "Raj Mehta" typed into the addressee field — names
 * nobody here, because the addressee decide/close rights refuse it with
 * `not_addressee`; a surface that told Raj the ask was his would be offering
 * him a question he cannot answer. `makeIsSelf` stays for AUTHORSHIP, where
 * a legacy name-only stamp is still the best evidence there is.
 */
export function makeIsAddressee(self: CurrentPrincipal | null): (ref: PrincipalRef) => boolean {
  if (self === null) return () => false;
  const caller = principalIds(self);
  return (ref: PrincipalRef): boolean => refNamesCaller(ref, caller);
}

/** The suffix a name-only addressee carries wherever it is shown (issue #433). */
export const UNLINKED_ADDRESSEE_SUFFIX = "(not linked to an account)";

/**
 * The hint the asker and editors see under a name-only addressee: the ask can
 * only be answered once it names the person's account.
 */
export const UNLINKED_ADDRESSEE_HINT =
  "This name isn't linked to an account, so it can't be answered as addressed. Ask again and pick the person from the list to send it to their account.";

/**
 * The shorter hint shown when a one-click re-send sits right under it (issue
 * #471 D5): the button IS the remedy, so the "ask again and pick" half would
 * send the reader to do by hand what the button beside it does.
 */
export const UNLINKED_ADDRESSEE_RESEND_HINT =
  "This name isn't linked to an account, so it can't be answered as addressed.";

/** The Re-send button's label (issue #471 D5). */
export function resendLabel(target: PrincipalRef): string {
  return `Re-send to ${target.name}`;
}

/**
 * The Re-send button's tooltip: the write is the viewer's own, not a system
 * correction — the new request goes out under their name.
 */
export function resendTitle(target: PrincipalRef, kind: "signoff" | "assignment"): string {
  return kind === "signoff"
    ? `Sends a new sign-off request to ${target.name} as you, and closes this one.`
    : `Re-assigns this to ${target.name}'s account, as you.`;
}

/**
 * The account a name-only addressee can be re-sent to, or null (issue #471
 * D5).
 *
 * Only for an unlinked addressee, and only when the name resolves — by the
 * SAME rule the ask composer's free-text row uses (`resolveTypedRef`: the
 * whole label, or one word of it; an exact label breaks a tie) — to EXACTLY
 * ONE listed person who carries a principal id. Ambiguous, unmatched, or
 * matched to an id-less row: null, and the caller keeps today's hint.
 *
 * Three rows never take part:
 *   - agents — approving is a human act, and a re-send names a person;
 *   - `exclude` — the viewer themself (re-sending to yourself is not a fix);
 *   - the addressee's OWN ECHO: `deriveParticipants` lists every marker's
 *     `assignedTo`, so the ask's `{name: "Raj"}` sits in the candidates as an
 *     id-less "Raj", and `resolveTypedRef`'s exact-label tie-break would pick
 *     it over "Raj Mehta" every time. Only id-less rows with exactly the
 *     addressee's name are dropped; any OTHER id-less row still counts toward
 *     ambiguity.
 *
 * `exactOnly` (the mentionables roster reported itself `partial`): the list
 * may be missing people, so a first-name match to the one "Raj Mehta" we can
 * see is no proof there is only one Raj. Then only a case-insensitive
 * full-name match to exactly one account qualifies.
 *
 * This only PROPOSES. Nothing rewrites a marker on its own — the re-send is a
 * write the viewer makes by clicking, attributed to them.
 */
export function resendTarget(
  assignee: PrincipalRef | undefined,
  candidates: readonly PrincipalRef[],
  opts: {
    exclude?: (ref: PrincipalRef) => boolean;
    exactOnly?: boolean;
    /**
     * Issue #944 D5: the host's reviewer rows prove the addressee's id is no
     * account (`accountKnown: false`). Such an ask is as unanswerable as a
     * name-only one, so it is re-sendable on the same rules. Only the
     * caller's evidence opens this door — an id-addressed ask is otherwise
     * never re-addressed.
     */
    accountUnknown?: boolean;
  } = {}
): PrincipalRef | null {
  if (assignee === undefined) return null;
  if (!isUnlinkedAddressee(assignee) && opts.accountUnknown !== true) return null;
  const name = typeof assignee.name === "string" ? assignee.name.trim() : "";
  if (name === "") return null;
  const lower = name.toLowerCase();
  const hasId = (c: PrincipalRef): boolean =>
    typeof c.principalId === "string" && c.principalId !== "";
  const deadId = hasId(assignee) ? assignee.principalId : null;
  const people = candidates.filter(
    (c) =>
      c.principalKind !== "agent" &&
      !(opts.exclude?.(c) ?? false) &&
      !(!hasId(c) && typeof c.name === "string" && c.name.trim().toLowerCase() === lower) &&
      // #944 D5: the dead id's own echo — `deriveParticipants` lists it WITH
      // its id, so the exact-label tie-break would "re-send" to the very
      // account that does not exist.
      !(deadId !== null && c.principalId === deadId)
  );
  if (opts.exactOnly === true) {
    const exact = people.filter(
      (c) => typeof c.name === "string" && c.name.trim().toLowerCase() === lower
    );
    return exact.length === 1 && hasId(exact[0]!) ? exact[0]! : null;
  }
  const resolved = resolveTypedRef(name, people);
  if (resolved === null) return null;
  return hasId(resolved) ? resolved : null;
}

/**
 * Does an open ask already name `target`'s account? The duplicate guard on
 * the re-send (issue #471 D5).
 *
 * By id first. The web cannot map a WorkOS user id (`user_…`, how the roster
 * lists an in-org grantee who has never signed in) to the principal row id
 * the same person gets on first sign-in — except for the viewer, whose
 * `principalIds` carry both — so an id-addressed ask whose name is exactly the
 * target's full name also counts. That can only HIDE the button (for two
 * people sharing a full name); it never sends anything.
 */
export function askAlreadyNames(
  ref: PrincipalRef | undefined,
  target: PrincipalRef
): boolean {
  if (ref === undefined || typeof ref.principalId !== "string" || ref.principalId === "") {
    return false;
  }
  if (ref.principalId === target.principalId) return true;
  return (
    typeof ref.name === "string" &&
    ref.name.trim() !== "" &&
    ref.name.trim().toLowerCase() === target.name.trim().toLowerCase()
  );
}

/**
 * The composer's miss copy for a name that matches a PENDING grantee (issue
 * #471 D4 case a): someone the document IS shared with, whose grant no
 * account has claimed yet — so there is no id to address, but they are not a
 * stranger either.
 */
export const PENDING_GRANTEE_ASK_MESSAGE =
  "They haven't opened this document yet, so they can't be asked by name. They've already been sent the share invitation.";

/** A person the document is shared with whose grant no account has claimed. */
export interface PendingGrantee {
  /** The row's label — a display name, or the address when that is all there is. */
  name: string;
  email: string;
}

/**
 * The document's pending grantees, read from the reviewer-status rows (issue
 * #471 D4): PERSON rows the server placed by a grant — they have an address —
 * with no principal behind them yet. A name-only sign-off addressee
 * (`resolvable: false`) is not one: that row IS the miss.
 *
 * The rows are owner-gated, so a viewer who cannot read them passes nothing
 * and every miss stays a miss: case (a) is never claimed without evidence.
 */
export function pendingGranteesFrom(
  rows: readonly ReviewerStatusRow[] | null | undefined
): PendingGrantee[] {
  if (rows === null || rows === undefined) return [];
  const out: PendingGrantee[] = [];
  for (const row of rows) {
    if (!row.resolvable) continue;
    if (row.principalId !== null && row.principalId !== "") continue;
    if (row.email === null || row.email.trim() === "") continue;
    out.push({ name: row.name, email: row.email });
  }
  return out;
}

/**
 * Does a typed (or name-only) addressee name one of those pending grantees?
 *
 * Against the ADDRESS: the whole address, or its LOCAL part — never the
 * domain, which would make "acme.example" match everyone invited from Acme.
 * Against the NAME: the composer's word rule (`nameAddressesDisplayName`),
 * but only when the label is a real name; a label that is itself an address
 * has been covered by the address half, domain excluded.
 */
export function nameMatchesPendingGrantee(
  typed: string,
  grantees: readonly PendingGrantee[]
): boolean {
  const wanted = typed.trim().toLowerCase();
  if (wanted === "") return false;
  for (const g of grantees) {
    const email = g.email.trim().toLowerCase();
    const at = email.lastIndexOf("@");
    const local = at > 0 ? email.slice(0, at) : email;
    if (wanted === email || wanted === local) return true;
    const label = g.name.trim();
    if (label !== "" && !label.includes("@") && nameAddressesDisplayName(wanted, label)) {
      return true;
    }
  }
  return false;
}

/**
 * The "Me" row of the Ask for sign-off picker (issue #1484), or null when the
 * viewer is not offered one: only a viewer whose own grant approves
 * (`selfCanApprove` — the addressee door refuses a self-made ask, #269), and
 * never an agent (approving is a human act, ADR-016 §1). The roster's own row
 * for the viewer is preferred, by id (it may carry the principal ROW id the
 * host addresses asks by); else one is built from the identity. Shared by the
 * desktop composer and the phone sheet so the two cannot drift.
 */
export function signoffSelfRef(
  self: CurrentPrincipal | null | undefined,
  participants: readonly PrincipalRef[],
  selfCanApprove: boolean
): PrincipalRef | null {
  if (!selfCanApprove || self === null || self === undefined) return null;
  if (self.principalId === "" || self.principalKind === "agent") return null;
  const isAddressee = makeIsAddressee(self);
  const listed = participants.find(
    (p) => p.principalId !== undefined && p.principalId !== "" && isAddressee(p)
  );
  return (
    listed ?? {
      name: self.displayName,
      principalId: self.principalId,
      principalKind: self.principalKind,
    }
  );
}

/**
 * The pool a name typed into "Someone else's name" is resolved against
 * (`resolveTypedRef`) when the picker also lists the viewer as "Me" (issue
 * #1484). The others come FIRST: "Dana" typed by Dana Lee means her colleague
 * Dana Park, and resolving it against both would make it ambiguous and store
 * it name-only. The self row is the pool only when the typed text is the
 * viewer's whole name (case-insensitive), or when nobody among the others
 * answers to it.
 */
export function typedSignoffPool(
  typed: string,
  others: readonly PrincipalRef[],
  selfRef: PrincipalRef | null
): readonly PrincipalRef[] {
  if (selfRef === null) return others;
  const name = typed.trim();
  if (name === "") return others;
  if (name.toLowerCase() === selfRef.name.trim().toLowerCase()) {
    // A colleague with the viewer's exact display name: the whole name no
    // longer says which of them is meant, so both stay in the pool and the
    // resolver reports the ambiguity instead of silently picking the viewer.
    const namesakes = others.filter(
      (c) => typeof c.name === "string" && c.name.trim().toLowerCase() === name.toLowerCase()
    );
    return namesakes.length > 0 ? [selfRef, ...namesakes] : [selfRef];
  }
  const othersAnswer = others.some(
    (c) => typeof c.name === "string" && nameAddressesDisplayName(name, c.name)
  );
  return othersAnswer ? others : [selfRef];
}

/**
 * The Ask for sign-off candidates (issue #1175): the human participants minus
 * agents (approving is a human act, ADR-016 §1) and minus every guest SESSION
 * stamp (a comment author, never an addressee), plus any extra addressees the
 * caller supplies. Deduped id-first.
 */
export function signoffCandidatesFor(
  humans: readonly PrincipalRef[],
  extraAddressees: readonly PrincipalRef[]
): PrincipalRef[] {
  return dedupePrincipalRefs([
    ...humans.filter((p) => p.principalKind !== "agent" && !isGuestPrincipalId(p.principalId)),
    ...extraAddressees,
  ]);
}

/**
 * How an addressee is named on a card: its name, plus the unlinked suffix when
 * it is a person with no account behind it (issue #433).
 */
export function addresseeLabel(ref: PrincipalRef): string {
  const name = typeof ref.name === "string" && ref.name.trim() !== "" ? ref.name : "someone";
  return isUnlinkedAddressee(ref) ? `${name} ${UNLINKED_ADDRESSEE_SUFFIX}` : name;
}

/** The suffix an addressee the host proved is no account carries (issue #944 D5). */
export const UNKNOWN_ACCOUNT_SUFFIX = "(unknown account)";

/**
 * The tooltip on that suffix (#944 D5): what the label means, and the two
 * ways out — the card's Cancel request, or a re-send.
 */
export const UNKNOWN_ACCOUNT_HINT =
  "This request names an account this workspace doesn't know, so nobody can answer it. Cancel it, or re-send it to the right person.";

/**
 * Principal ids the host LOOKED UP and found no account for, read from the
 * reviewer-status rows (issue #944 D5): a row whose `accountKnown` is
 * explicitly `false`. Absent means known or not looked up, never unknown.
 * The rows are owner-gated, so a viewer who cannot read them passes nothing
 * and no card is ever labelled without evidence.
 */
export function unknownAccountIdsFrom(
  rows: readonly ReviewerStatusRow[] | null | undefined
): ReadonlySet<string> {
  const out = new Set<string>();
  if (rows === null || rows === undefined) return out;
  for (const row of rows) {
    if (row.accountKnown !== false) continue;
    if (row.principalId === null || row.principalId === "") continue;
    out.add(row.principalId);
  }
  return out;
}

/**
 * Does this addressee name an id the host proved is no account (#944 D5)?
 * By the exact id only: the rollup keys an unknown id by itself (it has no
 * alias to fold into), and a name never stands in for one.
 */
export function isUnknownAccountAddressee(
  ref: PrincipalRef,
  unknownIds: ReadonlySet<string> | undefined
): boolean {
  if (unknownIds === undefined || unknownIds.size === 0) return false;
  const id = ref.principalId;
  return typeof id === "string" && id !== "" && unknownIds.has(id);
}

/**
 * `addresseeLabel`, plus the #944 D5 suffix when the caller holds the host's
 * proof that the addressee's id is no account. Without that proof it is
 * exactly `addresseeLabel` — nobody sees a claim the host did not make.
 */
export function addresseeLabelWithEvidence(ref: PrincipalRef, accountUnknown: boolean): string {
  if (!accountUnknown) return addresseeLabel(ref);
  const name = typeof ref.name === "string" && ref.name.trim() !== "" ? ref.name : "someone";
  return `${name} ${UNKNOWN_ACCOUNT_SUFFIX}`;
}

/** Who is looking, for `decideBlockForAsk` — the phone knows no display name. */
export interface DecideBlockViewer {
  principalId: string;
  aliases?: readonly string[];
  displayName?: string;
}

/**
 * Why THIS open sign-off request, which names the viewer, does not let them
 * decide — or null when it does not name them at all (issue #445).
 *
 * Only meaningful for a viewer the surface has already found cannot decide
 * (no `edit`, and `addresseeDecideRight` admitted nothing): it classifies the
 * dead end, it never grants. The classes mirror the door's own rule
 * (addressee-decide-right.ts): the auditor role lifts nothing; a request typed
 * as a bare name that matches the viewer's display name is lifted by a
 * re-send picked from the list; a request the viewer sent themselves admits
 * nobody; anything else is the plain capability rung.
 */
export function decideBlockForAsk(
  marker: Pick<Annotation, "type" | "status" | "assignedTo" | "principalId" | "author">,
  viewer: DecideBlockViewer | null,
  opts: { roleAdmitted?: boolean } = {}
): DecideBlock | null {
  if (viewer === null) return null;
  if (marker.type !== "approval_request" || marker.status !== "open") return null;
  const assignee = marker.assignedTo;
  if (assignee === undefined || assignee === null || typeof assignee !== "object") return null;
  const caller = principalIds(viewer);
  const byId = refNamesCaller(assignee, caller);
  const displayName = viewer.displayName ?? "";
  const byName =
    !byId &&
    isUnlinkedAddressee(assignee) &&
    displayName.trim() !== "" &&
    refMatchesStamp(assignee, { displayName });
  if (!byId && !byName) return null;
  if (opts.roleAdmitted === true) return { kind: "auditor" };
  // The viewer's OWN request first, whichever way it names them: a re-send
  // from "the person who asked" would be the viewer asking themselves again,
  // which admits nothing (#269). Only someone else's typed-name ask is lifted
  // by a re-send.
  const creator = marker.principalId;
  if (typeof creator === "string" && creator !== "" && refNamesCaller({ principalId: creator }, caller)) {
    return { kind: "own_ask" };
  }
  if (byName) {
    const asker = typeof marker.author === "string" && marker.author.trim() !== "" ? marker.author : null;
    return { kind: "name_only", asker };
  }
  return { kind: "capability" };
}

/**
 * The document-level answer for a surface with no single card to speak for
 * (the phone's review bar and its quick Approve): the most actionable block
 * any open request on the document names — a re-send beats "you asked
 * yourself" beats the capability rung — falling back to the capability rung,
 * or the auditor role when the read was admitted by role.
 */
export function decideBlockFor(
  markers: readonly Annotation[],
  viewer: DecideBlockViewer | null,
  opts: { roleAdmitted?: boolean } = {}
): DecideBlock {
  if (opts.roleAdmitted === true) return { kind: "auditor" };
  let best: DecideBlock | null = null;
  const rank = (b: DecideBlock): number =>
    b.kind === "name_only" ? 3 : b.kind === "own_ask" ? 2 : 1;
  for (const m of markers) {
    const block = decideBlockForAsk(m, viewer, opts);
    if (block !== null && (best === null || rank(block) > rank(best))) best = block;
  }
  return best ?? { kind: "capability" };
}
