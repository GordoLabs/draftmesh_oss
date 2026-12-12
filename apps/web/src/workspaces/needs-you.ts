// One definition of "Needs you" for Home, a document and the phone shell.
//
// The inbox partition owns identity and lane semantics. This module narrows
// its broader queue (which also contains news and ambient questions) to work
// directly addressed to the viewer. Document reads must include approval
// records as context: the partition uses the latest one to recognize that a
// suggestion would change text the viewer signed off on.

import type { Annotation, WorkspaceSummary } from "@draftmesh/contracts";
import {
  partitionInbox,
  type InboxItem,
  type InboxReason,
  type InboxSource,
  type PartitionOptions,
} from "../inbox/inbox-partition";
import type { CurrentPrincipal } from "./identity-store";

export const NEEDS_YOU_REASONS: ReadonlySet<InboxReason> = new Set<InboxReason>([
  "signoff-requested",
  "assigned",
  "mentioned",
  "asked",
  // #1167 D6: solo only — partitionInbox never produces it without `solo`.
  "for-you",
]);

export function needsYouItems(
  sources: readonly InboxSource[],
  self: CurrentPrincipal | null,
  opts?: PartitionOptions
): InboxItem[] {
  return partitionInbox(sources, self, opts).filter((item) => NEEDS_YOU_REASONS.has(item.reason));
}

export function docNeedsYou(
  markers: readonly Annotation[],
  docPath: string,
  self: CurrentPrincipal | null,
  opts?: PartitionOptions
): InboxItem[] {
  const sources: InboxSource[] = markers
    .filter((marker) => marker.type === "approval" || marker.status === "open")
    .map((marker) => ({ docPath, marker }));
  return needsYouItems(sources, self, opts);
}

/**
 * #1167 D2: the inbox reasons the DESKTOP lists somewhere — Waiting on you
 * (the needs-you rows) plus `replied`, which reaches Updates through its own
 * arm. `partitionUpdates` dedupes its guest-comment rows against exactly
 * these, so a row the desktop does not render (`unanswered`) is never deduped
 * into nothing. The phone lists its whole queue and passes `"all"`.
 */
export const DESKTOP_LISTED_REASONS: ReadonlySet<InboxReason> = new Set<InboxReason>([
  ...NEEDS_YOU_REASONS,
  "replied",
]);

/**
 * #1168: does the viewer's standing on this workspace admit answering any
 * question (edit or above)? The answer door refuses only a sub-edit share
 * grantee the addressee rule does not name; an owned workspace
 * (`access !== "shared"` — absent means owned) is never refused.
 * A shared workspace is edit only where its summary says the caller holds
 * edit on EVERY document there (`workspaceCapability`, issue #1583: a
 * whole-workspace Edit grant, by the host's one decision); otherwise it is not
 * known here: false, and the party rule alone decides. Unknown summary:
 * false, the safe direction (Reply always works).
 *
 * The ONE web reading of "may edit any document here, and create new ones":
 * the shell's New document affordance reads it too.
 */
export function callerCanEdit(
  summary: Pick<WorkspaceSummary, "access" | "workspaceCapability"> | null | undefined
): boolean {
  if (summary === undefined || summary === null) return false;
  return summary.access !== "shared" || summary.workspaceCapability === "edit";
}
