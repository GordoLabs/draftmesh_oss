// Whose sign-off a write put out of date (issue #741, stale-signoff spec D12).
//
// The warning before editing a signed document cannot come before an agent's
// save — there is no keystroke to interrupt — so it comes in the save's
// answer instead: `outdated`, the standing decisions this one write took from
// current to out of date. Both hosts' `save` and an accepting
// `decideSuggestion` call this one helper, so the local door, the cloud host,
// MCP and the CLI can never name different people for the same write.
//
// The rule is D1's transition, verbatim: a decision is listed when it stood
// before the write and after it (same reviewer, same marker), pinned the text
// as it was (`payload.contentHash === contentHash(before)`), and no longer
// pins the text as it is (`!== contentHash(after)`). So an already-stale
// decision is never listed again, and a marker-only write lists nothing: the
// strip rule keeps `contentHash` still under a marker change.
//
// Never a gate: this reads two strings and returns a list. No write waits on
// it or is refused by it.

import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";
import { docFormatForPath, parseMarkers, standingApprovals, supportsMarkers } from "@draftmesh/contracts";
import { contentHash } from "./content-hash.js";

/** One decision a write put out of date, as the save result reports it. */
export interface OutdatedSignoff {
  /** The decider's display name as stamped on the marker. */
  name: string;
  decision: "approved" | "changes_requested";
}

/**
 * The standing decisions `after` took out of date, in document order. `before`
 * is the stored text the write replaced (`null` for a create). Empty for a
 * format that carries no markers, and whenever the prose did not move.
 */
export function outdatedBySave(path: string, before: string | null, after: string): OutdatedSignoff[] {
  // Called after the write has landed: a failure here must never turn a
  // committed save into an error, so it degrades to "nobody named".
  try {
    return outdatedBySaveUnguarded(path, before, after);
  } catch {
    return [];
  }
}

function outdatedBySaveUnguarded(path: string, before: string | null, after: string): OutdatedSignoff[] {
  if (before === null || !supportsMarkers(docFormatForPath(path))) return [];
  const beforeHash = contentHash(before);
  const afterHash = contentHash(after);
  if (beforeHash === afterHash) return [];
  // Same reviewer, same record: the decision as STORED is the one named, so
  // a save that also rewrites an envelope's author cannot rename the signer.
  const storedById = new Map(standingApprovals(parseMarkers(before).annotations).map((m) => [m.id, m]));
  const out: OutdatedSignoff[] = [];
  for (const m of standingApprovals(parseMarkers(after).annotations)) {
    const stored: Annotation | undefined = storedById.get(m.id);
    if (stored === undefined || stored.principalId !== m.principalId) continue;
    const payload = stored.payload as ApprovalPayload;
    if (payload.contentHash !== beforeHash || (m.payload as ApprovalPayload).contentHash === afterHash) continue;
    out.push({
      name: stored.author !== null && stored.author !== "" ? stored.author : "Someone",
      decision: payload.decision === "changes_requested" ? "changes_requested" : "approved",
    });
  }
  return out;
}
