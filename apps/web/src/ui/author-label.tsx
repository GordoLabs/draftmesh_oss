// Shared author attribution formatter and badge for DraftMesh web app.
//
// ONE formatter, reused by all three annotation surfaces (chip, reply, history).
// Rules:
//   - A present (non-null, non-empty) author value -> rendered verbatim.
//   - A null/empty/undefined author -> "Unattributed" (legacy; history not rewritten).
//   - "Unknown" is NEVER returned — a null/empty author is attribution-absent, not unknown.
//   - Kind badge rendered only when a present author exists.
//   - Display fields are hints only — never used for logic, never trusted.
//   - No dangerouslySetInnerHTML, no new deps.

import type { JSX } from "react";
import { isGuestPrincipalId } from "@draftmesh/contracts";
import type { PrincipalKind } from "@draftmesh/contracts";
import { markerProvenance } from "./provenance";

// ---------------------------------------------------------------------------
// Pure helpers (testable in isolation)
// ---------------------------------------------------------------------------

/**
 * Resolve the display label for an author field.
 * - Present author (non-null, non-empty) -> that name.
 * - null / undefined / "" -> "Unattributed" (legacy marker; history not rewritten).
 * NEVER returns "Unknown".
 */
export function authorLabel(author: string | null | undefined): string {
  if (author == null || author === "") {
    return "Unattributed";
  }
  return author;
}

/**
 * True when the author is a real present value (non-null, non-empty).
 * Callers use this to decide whether to show a kind badge or neutral styling.
 */
export function hasAuthor(author: string | null | undefined): boolean {
  return author != null && author !== "";
}

// ---------------------------------------------------------------------------
// AuthorKindBadge
// ---------------------------------------------------------------------------

/**
 * Small kind badge.
 * - principalId in the `gl_` guest namespace -> "Guest · unverified" badge, zinc styling.
 * - a `gl_` principalId with principalKind "agent" (#1191 D10, a guest link's
 *   agent) -> "AI · Guest · unverified", aria-label "agent, guest, unverified",
 *   violet styling.
 * - principalKind "agent" -> "AI" badge, aria-label "agent", violet styling.
 * - principalKind "user" / "service_account" / undefined -> "Human" badge, aria-label "human", zinc styling.
 * Always has a non-empty aria-label — never color-only.
 *
 * The WORD, not an initial (issue #277). A lone "H" read as somebody's
 * initial — and got stranger when two people had one — and its expansion
 * lived in `title`, which no touch device can reach. The words are short
 * already; the aria-label and title stay for screen readers and pointers.
 *
 * GUEST FIRST, deliberately (ADR-008 §7). A guest comment is stamped
 * `principalKind:"user"` with a self-asserted name, and the ONLY offline
 * signal that it is unverified is the `gl_` principalId prefix. Checking it
 * ahead of every other rule is what makes the treatment independent of the
 * email-domain heuristics that produced the false-"AI"-badge bug
 * (869f172a012f) — a guest is never inferred from what their name looks like.
 * Zinc, like the human badge: a guest is a person, not a machine.
 */
export function AuthorKindBadge(props: {
  principalId?: string | null;
  principalKind?: PrincipalKind | null;
  className?: string;
}): JSX.Element {
  const { principalId, principalKind, className } = props;
  const isGuest = isGuestPrincipalId(principalId);
  // #1191 D10: a guest link's agent — a page-less post, or one marked
  // "Posted by my agent" — is BOTH: still an unverified guest, and a machine.
  // Only the server sets `principalKind: "agent"` on a `gl_` stamp.
  const isGuestAgent = isGuest && principalKind === "agent";
  const isAgent = principalKind === "agent";
  const ariaLabel = isGuestAgent
    ? "agent, guest, unverified"
    : isGuest
      ? "guest, unverified"
      : isAgent
        ? "agent"
        : "human";
  const text = isGuestAgent ? "AI · Guest · unverified" : isGuest ? "Guest · unverified" : isAgent ? "AI" : "Human";
  const colorClasses = isAgent
    ? "bg-violet-100 text-violet-700 border-violet-200"
    : "bg-zinc-100 text-zinc-500 border-zinc-200";

  return (
    <span
      aria-label={ariaLabel}
      title={ariaLabel}
      className={[
        "inline-flex shrink-0 items-center justify-center",
        "rounded border px-1 text-[9px] font-semibold leading-4 select-none",
        colorClasses,
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {text}
    </span>
  );
}

// ---------------------------------------------------------------------------
// AuthorAttribution
// ---------------------------------------------------------------------------

/**
 * Convenience component: name + kind badge together.
 * - Long names are truncated via CSS with the full value exposed via title and aria-label.
 * - Kind badge is rendered only when there is a present author (never badges "Unattributed").
 * - A `gl_` principalId renders the self-asserted name plus "Guest · unverified".
 * - "Unknown" never appears in rendered output.
 *
 * Display fields are hints only — never used for logic, never trusted.
 *
 * Reused by the annotation chip (top-level author) and reply items.
 * (Version-history rows compose historyProvenance() + AuthorKindBadge themselves —
 * they add a per-row assurance hint and "via" between the two; see history-panel.tsx.)
 */
export function AuthorAttribution(props: {
  author: string | null | undefined;
  principalId?: string | null;
  principalKind?: PrincipalKind | null;
  className?: string;
}): JSX.Element {
  const { author, principalId, principalKind, className } = props;
  // The name/badge decision goes through the shared provenance formatter
  // (issue #765) so cards, popouts, the guest viewer and History cannot drift.
  const prov = markerProvenance({ author, principalId, principalKind });
  const present = prov.subjectKind !== "none";
  const label = prov.subject;

  return (
    <span
      className={["inline-flex items-center gap-1 min-w-0", className]
        .filter(Boolean)
        .join(" ")}
    >
      {/* Name: truncated at CSS level; full value exposed via title + aria-label */}
      <span
        className="truncate"
        title={present ? label : undefined}
        aria-label={present ? label : undefined}
      >
        {label}
      </span>
      {/* Kind badge: only rendered when a present author exists */}
      {present ? (
        <AuthorKindBadge principalId={principalId} principalKind={principalKind} />
      ) : null}
    </span>
  );
}
