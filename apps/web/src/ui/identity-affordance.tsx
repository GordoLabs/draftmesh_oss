// Identity display (IDENT-003, ENH-1a): the read-only "Commenting as <name>"
// header line and the attribution advisory beside the version history.
//
// Invariants:
//   - Never renders "Unknown" — uses authorLabel() which returns "Unattributed"
//     for missing values.
//   - No dangerouslySetInnerHTML.

import type { JSX } from "react";
import { useIdentity } from "../workspaces/use-identity";
import type { IdentityStore } from "../workspaces/identity-store";
import { authorLabel } from "./author-label";

// ---------------------------------------------------------------------------
// Free-tier attribution advisory (IDENT-008)
// ---------------------------------------------------------------------------

/**
 * Attribution advisory under the Version-history panel. The copy is
 * tier-aware (issue #42, "Option C"):
 *
 *   - assurance="self-asserted" (default) — the honest free/local line:
 *     attribution here is self-asserted provenance, not a tamper-proof/verified
 *     sign-off. This is what Version history shows when NOT signed into an
 *     account. The word "verified" must never appear as a positive claim in
 *     THIS branch — the free tier must not imply tamper-proofing (ADR-007).
 *
 *   - assurance="account" — shown in Version history only where attribution is
 *     genuinely VERIFIED: the cloud host, where every write is stamped from a
 *     per-request WorkOS session. The caller gates this (see the `verifiedAccount`
 *     prop thread); a signed-in *local* host is an unsigned overlay and stays
 *     self-asserted. It credits the verified account for NEW versions without
 *     over-claiming the mixed history: pre-sign-in commits and cooperating-agent
 *     edits stay self-asserted forever (ADR-007 §4, forward-only), so the line
 *     names both. Do NOT suppress the advisory outright on the account tier — a
 *     blank line reads as "everything here is verified," recreating the trust
 *     problem the honesty copy exists to prevent (issue #42, Option A rejected).
 *
 * Single-sourced here so the two call sites never drift. Static, non-interactive
 * (no focus trap). Final wording is owner/copy-review's call (issue #42).
 */
export function AttributionAdvisory(props: {
  assurance?: "self-asserted" | "account";
}): JSX.Element {
  const assurance = props.assurance ?? "self-asserted";
  return (
    <p className="text-[11px] text-zinc-400">
      {assurance === "account"
        ? "New versions are attributed to your verified account, and an agent's edits to the credential it used. Older versions may carry a name nobody verified."
        : "Attribution is self-asserted, not verified."}
    </p>
  );
}

// ---------------------------------------------------------------------------
// IdentityDisplay — display-only header rendering (ENH-1a, 2026-07-03)
// ---------------------------------------------------------------------------

export interface IdentityDisplayProps {
  store: IdentityStore;
}

/**
 * Display-only local identity text for the header (ENH-1a).
 *
 * Renders plain text — "Commenting as <name>" — with no input and no Save
 * button: the name comes from the signed-in identity. Never renders
 * "Unknown"; falls back to authorLabel()'s "Unattributed" when no name is
 * known yet.
 */
export function IdentityDisplay(props: IdentityDisplayProps): JSX.Element {
  const { store } = props;
  const identity = useIdentity(store);

  if (identity.kind === "loading") {
    return (
      <span
        role="status"
        aria-live="polite"
        aria-busy="true"
        className="text-[11px] text-zinc-500"
      >
        Loading identity…
      </span>
    );
  }

  const displayName =
    identity.kind === "ready"
      ? identity.principal.displayName
      : identity.kind === "error"
        ? (identity.lastKnown?.displayName ?? null)
        : null;

  const label = authorLabel(displayName);

  return (
    <span className="text-[11px] text-zinc-600" title={label}>
      Commenting as {label}
    </span>
  );
}
