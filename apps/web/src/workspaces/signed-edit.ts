// Who a text change would affect, said before the change (issue #741,
// stale-signoff spec D12).
//
// Edit saves as you type, so the only moment to warn is before the first
// keystroke: entering Edit or Source. Two triggers, and only two:
//
//   (a) a CURRENT standing `approved` decision — the signature case;
//   (b) open comments or questions written through a guest link
//       (`isGuestPrincipalId`) — outside counsel and suppliers, whose
//       position nobody inside the organization will notice moving.
//
// Any open comment (c) and a per-workspace setting (d) were rejected: most
// working documents carry open comments, and a prompt on every edit trains
// people to click through it. A cross-tenant member is not detectable from
// the marker here; they count under (a) through their approvals.
//
// "Current" is the toolbar's rule, verbatim: the decision's pinned
// `contentHash` equals the document's, and `""` (an older daemon gave us
// nothing to compare) accuses nobody — so it warns about nobody either.
//
// Never a gate: these are read-only facts for a confirm and a line of copy.

import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";
import { isGuestPrincipalId, standingApprovals } from "@draftmesh/contracts";

export interface SignedEditWarning {
  /** Display names of the current approvals, newest first. */
  signers: string[];
  /** Open guest-link comments and questions, per guest, in document order. */
  guestComments: { name: string; count: number }[];
}

function nameOf(marker: Annotation): string {
  return marker.author !== null && marker.author !== "" ? marker.author : "Someone";
}

function decidedAt(marker: Annotation): number {
  const ms = Date.parse(marker.timestamp ?? "");
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/** The standing `approved` decisions that still pin the text as it is. */
export function currentApprovals(markers: readonly Annotation[], contentHash: string): Annotation[] {
  if (contentHash === "") return [];
  return standingApprovals([...markers])
    .filter((m) => {
      const payload = m.payload as ApprovalPayload;
      return payload.decision === "approved" && payload.contentHash === contentHash;
    })
    .sort((x, y) => decidedAt(y) - decidedAt(x));
}

/** Null when neither trigger holds — then nothing is said. */
export function signedEditWarning(markers: readonly Annotation[], contentHash: string): SignedEditWarning | null {
  const signers = currentApprovals(markers, contentHash).map((m) =>
    isGuestPrincipalId(m.principalId) ? `${nameOf(m)} (guest)` : nameOf(m)
  );
  const byGuest = new Map<string, number>();
  for (const m of markers) {
    if (m.type !== "comment" && m.type !== "question") continue;
    if (m.status !== "open" || !isGuestPrincipalId(m.principalId)) continue;
    byGuest.set(nameOf(m), (byGuest.get(nameOf(m)) ?? 0) + 1);
  }
  const guestComments = [...byGuest].map(([name, count]) => ({ name, count }));
  return signers.length === 0 && guestComments.length === 0 ? null : { signers, guestComments };
}

/** "Grace", "Grace and Kenji", "Grace, Kenji and Raj". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The confirm's words: a headline and the sentences under it. Says
 *  *sign-off*, *text* and *version*, never *commit* or *hash*. */
export function signedEditCopy(warning: SignedEditWarning): { headline: string; body: string[] } {
  const body: string[] = [];
  const n = warning.signers.length;
  if (n > 0) {
    const which = n === 1 ? "that approval" : n === 2 ? "both approvals" : `all ${n} approvals`;
    body.push(
      `${joinNames(warning.signers)} approved the current text. Changing the text will put ${which} out of date.`
    );
  }
  for (const g of warning.guestComments) {
    const what = g.count === 1 ? "1 open comment" : `${g.count} open comments`;
    body.push(`${g.name} (guest) has ${what} here.`);
  }
  return {
    headline: n > 0 ? "This document is signed off." : "Outside comments are open here.",
    body,
  };
}

/**
 * The one line an Accept (desktop card, phone **Accept edit**) or the phone's
 * **Add photo…** carries on a signed document — no extra click. `null` when no
 * current approval would go out of date.
 */
export function acceptStalesLine(count: number, act: "Accepting" | "Adding a photo"): string | null {
  if (count <= 0) return null;
  return `${act} will put ${count === 1 ? "1 approval" : `${count} approvals`} out of date.`;
}

// "Edit anyway" arms Edit for that document for the rest of the page session:
// module state, so it outlives a remount of the document view (a panel switch,
// a path round-trip) and dies with the page.
const armed = new Set<string>();

export function armSignedEdit(ws: string, path: string): void {
  armed.add(`${ws}\u0000${path}`);
}

export function isSignedEditArmed(ws: string, path: string): boolean {
  return armed.has(`${ws}\u0000${path}`);
}

/** Tests only: forget every arming. */
export function resetSignedEditArming(): void {
  armed.clear();
}
