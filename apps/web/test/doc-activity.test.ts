// Per-document activity folded out of the inbox sweep (epic #406 Phase 2).
//
// The rules under test are the two that a later surface would otherwise
// re-invent differently: WHICH input feeds `open` (the raw sweep when the
// caller has it, the partitioned items when it doesn't) and which inbox
// reasons count as "waiting on you".

import { describe, expect, it } from "vitest";
import {
  docActivityFromInbox,
  docStateLine,
  type DocActivity,
} from "../src/workspaces/doc-activity";
import type { InboxItem, InboxLane, InboxReason, InboxSource } from "../src/inbox/inbox-partition";
import { marker } from "./helpers";

const DOC_A = "specs/alpha.md";
const DOC_B = "specs/beta.md";

function item(over: {
  docPath: string;
  reason: InboxReason;
  lane?: InboxLane;
  at?: number;
  id?: string;
}): InboxItem {
  return {
    id: over.id ?? `${over.docPath}::${over.reason}::${over.at ?? 0}`,
    lane: over.lane ?? "comment",
    docPath: over.docPath,
    marker: marker(),
    reason: over.reason,
    at: over.at ?? 1000,
  };
}

function source(docPath: string, type: string, id: string): InboxSource {
  return { docPath, marker: marker({ type: type as never, id }) };
}

describe("docActivityFromInbox", () => {
  it("counts needsMe only for reasons that address the viewer", () => {
    const map = docActivityFromInbox([
      item({ docPath: DOC_A, reason: "assigned" }),
      item({ docPath: DOC_A, reason: "mentioned" }),
      item({ docPath: DOC_A, reason: "asked" }),
      item({ docPath: DOC_A, reason: "signoff-requested", lane: "approval" }),
      // Neither of these is a direct address — see NEEDS_ME_REASONS.
      item({ docPath: DOC_A, reason: "replied" }),
      item({ docPath: DOC_A, reason: "unanswered" }),
    ]);
    expect(map.get(DOC_A)?.needsMe).toBe(4);
  });

  it("flags signoffRequested from the approval lane and nothing else", () => {
    const withApproval = docActivityFromInbox([
      item({ docPath: DOC_A, reason: "signoff-requested", lane: "approval" }),
    ]);
    expect(withApproval.get(DOC_A)?.signoffRequested).toBe(true);
    // The suggestion lane uses the same REASON word for "my sign-off is at
    // risk", which is not the same thing as being asked to sign off.
    const suggestionLane = docActivityFromInbox([
      item({ docPath: DOC_A, reason: "signoff-requested", lane: "suggestion" }),
    ]);
    expect(suggestionLane.get(DOC_A)?.signoffRequested).toBe(false);
  });

  it("takes latest as the newest at, and treats 0 as absent", () => {
    const map = docActivityFromInbox([
      item({ docPath: DOC_A, reason: "assigned", at: 5000, id: "a" }),
      item({ docPath: DOC_A, reason: "mentioned", at: 9000, id: "b" }),
      item({ docPath: DOC_B, reason: "assigned", at: 0, id: "c" }),
    ]);
    expect(map.get(DOC_A)?.latest).toBe(9000);
    expect(map.get(DOC_B)?.latest).toBeNull();
  });

  it("counts open from the partitioned items when no sweep is supplied", () => {
    const map = docActivityFromInbox([
      item({ docPath: DOC_A, reason: "assigned", id: "a" }),
      item({ docPath: DOC_A, reason: "replied", id: "b" }),
    ]);
    expect(map.get(DOC_A)?.open).toBe(2);
    expect(map.get(DOC_A)?.needsMe).toBe(1);
  });

  it("counts open from the whole sweep when one is supplied, not just my items", () => {
    const items = [item({ docPath: DOC_A, reason: "assigned", id: "a" })];
    const sources: InboxSource[] = [
      source(DOC_A, "comment", "m1"),
      source(DOC_A, "comment", "m2"),
      source(DOC_A, "question", "m3"),
      source(DOC_B, "comment", "m4"),
    ];
    const map = docActivityFromInbox(items, sources);
    expect(map.get(DOC_A)?.open).toBe(3);
    expect(map.get(DOC_A)?.needsMe).toBe(1);
    // A document with sweep activity but nothing addressed to me still gets a
    // row — the count button needs it even where the landing page does not.
    expect(map.get(DOC_B)).toEqual<DocActivity>({
      open: 1,
      needsMe: 0,
      signoffRequested: false,
      latest: null,
    });
  });

  it("counts open by the document header's own rule, not 'everything but a decision'", () => {
    // `open` IS ui/comments-filters' openThreadCount — the number the document
    // header prints. Restating it as "not an approval record" counted things
    // the panel refuses to show, and the landing then contradicted the header
    // one click above it.
    const map = docActivityFromInbox(
      [],
      [
        // An orphaned COMMENT has nothing left to point at: not a live thread.
        { docPath: DOC_A, marker: marker({ id: "orphan", orphaned: true }) },
        // An orphaned SUGGESTION still carries a decision someone owes.
        {
          docPath: DOC_A,
          marker: marker({ id: "sug", type: "suggestion" as never, orphaned: true }),
        },
        // Resolved is excluded from every count on every surface.
        { docPath: DOC_A, marker: marker({ id: "done", status: "resolved" }) },
        // A type this client does not know is not a thread it can render.
        { docPath: DOC_A, marker: marker({ id: "odd", type: "telemetry" as never }) },
        { docPath: DOC_A, marker: marker({ id: "live" }) },
      ]
    );
    expect(map.get(DOC_A)?.open).toBe(2);
  });

  it("excludes approval decision records from open but keeps approval requests", () => {
    const map = docActivityFromInbox(
      [],
      [
        source(DOC_A, "approval", "decision"),
        source(DOC_A, "approval_request", "request"),
        source(DOC_A, "comment", "c"),
      ]
    );
    expect(map.get(DOC_A)?.open).toBe(2);
  });

  it("omits documents with no activity at all", () => {
    expect(docActivityFromInbox([]).size).toBe(0);
    expect(docActivityFromInbox([], []).has(DOC_A)).toBe(false);
  });
});

describe("docStateLine", () => {
  // 2026-09-22T12:00:00Z, so the fixtures below land in known buckets.
  const NOW = Date.parse("2026-09-22T12:00:00.000Z");
  const YESTERDAY = "2026-09-21T09:00:00.000Z";
  const TWO_DAYS = "2026-09-20T09:00:00.000Z";
  const THREE_DAYS = "2026-09-19T09:00:00.000Z";

  function activity(over?: Partial<DocActivity>): DocActivity {
    return { open: 0, needsMe: 0, signoffRequested: false, latest: null, ...over };
  }

  it("prints the edit age and the open count", () => {
    expect(docStateLine(activity({ open: 3 }), YESTERDAY, NOW)).toBe("edited yesterday · 3 open");
  });

  it("prefers a sign-off request over the open count", () => {
    expect(docStateLine(activity({ open: 3, signoffRequested: true }), TWO_DAYS, NOW)).toBe(
      "edited 2d · sign-off requested"
    );
  });

  it("prints the age alone when nothing is outstanding", () => {
    expect(docStateLine(activity(), THREE_DAYS, NOW)).toBe("edited 3d");
    expect(docStateLine(undefined, THREE_DAYS, NOW)).toBe("edited 3d");
  });

  it("never leaves a dangling separator when the age is unknown", () => {
    expect(docStateLine(activity({ open: 2 }), null, NOW)).toBe("2 open");
    expect(docStateLine(activity({ signoffRequested: true }), undefined, NOW)).toBe(
      "sign-off requested"
    );
    expect(docStateLine(activity({ open: 2 }), "not a date", NOW)).toBe("2 open");
  });

  it("says nothing when nothing is known", () => {
    expect(docStateLine(undefined, null, NOW)).toBe("");
    expect(docStateLine(activity(), null, NOW)).toBe("");
  });
});
