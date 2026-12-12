/**
 * Supersession by REVIEWER KEY (issue #276 — spec D2, I3, I7).
 *
 * `computeApproval` used to remove the ONE prior approval whose `principalId`
 * matched the new stamp exactly. A guest stamp is `gl_<linkId>_<nonce>` where
 * the nonce is minted per browser per link, so one guest deciding from a
 * second device left two live decisions on the document — the defect the
 * focus group hit. The rule is now the reviewer key: a guest LINK is one
 * reviewer, a member is their principalId, and an unstamped marker is nobody.
 *
 * Every case here also asserts the prose and its contentHash are untouched:
 * plural removals are still a marker-only op, and a hash-moving write would
 * stale every approval pinned to the prose. `computeApproval`'s belt-2 check
 * turns drift into `ok:false, code:"server_error"`, so each case asserts the
 * write SUCCEEDED as well as that the prose survived — the hash equality
 * alone cannot tell a clean write from a refused one.
 */
import { describe, it, expect } from "vitest";
import { parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { computeAddMarker, computeApproval } from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, ApprovalBody } from "../../src/docs/doc-store.js";

const DOC = "# Plan\n\nthe prose that gets approved\n";

const APPROVE: ApprovalBody = { decision: "approved", baseVersionId: "v-base" };
const REQUEST_CHANGES: ApprovalBody = { decision: "changes_requested", baseVersionId: "v-base" };

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};
const BOB: AuthorStamp = {
  marker: { author: "Bob", principalId: "01BOB", principalKind: "user" },
  commitAuthor: { name: "Bob", email: "bob@e.local" },
  usedFallback: true,
};
/** The supplied-author agent path: named, but carrying no principalId at all. */
const UNSTAMPED: AuthorStamp = {
  marker: { author: "Nameless", principalKind: "agent" },
  commitAuthor: { name: "Nameless", email: "nameless@draftmesh.agent" },
  usedFallback: false,
};

const ALICE_REF: PrincipalRef = { principalId: "01ALICE", name: "Alice" };

/** Guest link ids are 26-char ULIDs by construction — `approvalReviewerKey` requires it. */
const LINK_ONE = "01JGUESTLINKONE".padEnd(26, "0");
const LINK_TWO = "01JGUESTLINKTWO".padEnd(26, "0");

/** One guest link seen from one browser: the link id is the reviewer, the nonce is not. */
function guest(linkId: string, nonce: string, name = "Elena"): AuthorStamp {
  const principalId = `gl_${linkId}_${nonce}`;
  return {
    // Exactly the shape `guest-service.ts` stamps: principalKind "user" with a
    // self-asserted name, guest-ness riding in the `gl_` id namespace.
    marker: { author: name, principalId, principalKind: "user" },
    commitAuthor: { name, email: `${principalId}@draftmesh.guest` },
    usedFallback: false,
  };
}

function approve(content: string, stamp: AuthorStamp, body: ApprovalBody = APPROVE) {
  const result = computeApproval(content, "plan.md", body, stamp);
  if (!result.ok) throw new Error(`approve failed: ${result.code}`);
  return result;
}

function addRequest(content: string, assignedTo: PrincipalRef): { content: string; marker: Annotation } {
  const body = {
    type: "approval_request",
    baseVersionId: "v-base",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: {},
    assignedTo,
  } as AddMarkerBody;
  const result = computeAddMarker(content, body, BOB, "plan.md");
  if (!result.ok) throw new Error(`addRequest failed: ${result.code}`);
  return { content: result.newContent, marker: result.marker };
}

/** Everything that is NOT a DraftMesh marker span — the bytes contentHash covers. */
function proseOf(content: string): string {
  return content.replace(/<!-- @draftmesh.*?-->\n?/g, "");
}

function approvalsIn(content: string): Annotation[] {
  return parseMarkers(content).annotations.filter((a) => a.type === "approval");
}

function statusOf(content: string, id: string): string | undefined {
  return parseMarkers(content).annotations.find((a) => a.id === id)?.status;
}

/**
 * A hand-authored approval marker — the shape a duplicate-carrying document in
 * the wild (or an older daemon) holds. Built through `serializeMarker` rather
 * than typed envelope JSON so a fixture that does not actually parse fails
 * here instead of silently testing nothing.
 */
function handAuthored(over: {
  id: string;
  principalId?: string;
  timestamp: string;
  author?: string;
  decision?: "approved" | "changes_requested";
}): string {
  const annotation: Annotation = {
    type: "approval",
    id: over.id,
    author: over.author ?? "Alice",
    ...(over.principalId !== undefined ? { principalId: over.principalId } : {}),
    principalKind: "user",
    timestamp: over.timestamp,
    status: "open",
    replies: [],
    payload: {
      decision: over.decision ?? "approved",
      contentHash: "sha256:whatever-they-saw",
      versionId: "v-old",
    },
    spliceByteOffset: 0,
  };
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error("fixture marker did not serialize");
  return ser.marker;
}

/** Prose + hand-authored markers, each on its own line — the on-disk shape. */
function docWith(...markers: string[]): string {
  return markers.length === 0 ? DOC : `${DOC}${markers.map((m) => `${m}\n`).join("")}`;
}

// ---------------------------------------------------------------------------
// D2 — a guest LINK is one reviewer, whatever browser the decision came from
// ---------------------------------------------------------------------------

describe("computeApproval: supersession by reviewer key", () => {
  it("one guest link's second browser supersedes its first, keeping the old marker's id", () => {
    const first = approve(DOC, guest(LINK_ONE, "nonce-a"));
    const seeded = first.newContent;
    expect(approvalsIn(seeded)).toHaveLength(1);
    const oldId = first.markerId;

    const second = approve(seeded, guest(LINK_ONE, "nonce-b"), REQUEST_CHANGES);
    const standing = approvalsIn(second.newContent);

    // One standing decision for the link, not two (I1).
    expect(standing).toHaveLength(1);
    expect(standing[0]?.id).toBe(oldId);
    // I7: the audit tap sees a same-id replacement — a verdict change, two rows.
    expect(second.markerId).toBe(oldId);
    expect(standing[0]?.principalId).toBe(`gl_${LINK_ONE}_nonce-b`);
    expect((standing[0]?.payload as { decision?: string } | undefined)?.decision).toBe(
      "changes_requested"
    );

    expect(proseOf(second.newContent)).toBe(DOC);
    expect(contentHash(second.newContent)).toBe(contentHash(DOC));
  });

  it("the issue's own repro: changes requested, then approved, from one link", () => {
    // The focus-group document carried Elena's `changes_requested` (v21) AND
    // her `approved` (v22) as equals — "two live answers from one person is
    // not a record". The later decision is now her position, full stop.
    const asked = approve(DOC, guest(LINK_ONE, "nonce-a"), REQUEST_CHANGES);
    const approved = approve(asked.newContent, guest(LINK_ONE, "nonce-b"), APPROVE);

    const standing = approvalsIn(approved.newContent);
    expect(standing).toHaveLength(1);
    expect(standing[0]?.id).toBe(asked.markerId);
    expect((standing[0]?.payload as { decision?: string } | undefined)?.decision).toBe("approved");
    expect(contentHash(approved.newContent)).toBe(contentHash(DOC));
  });

  it("two different guest links never supersede each other (I3)", () => {
    const one = approve(DOC, guest(LINK_ONE, "nonce-a", "Elena"));
    const two = approve(one.newContent, guest(LINK_TWO, "nonce-a", "Raj"));

    const standing = approvalsIn(two.newContent);
    expect(standing).toHaveLength(2);
    expect(standing.map((a) => a.id).sort()).toEqual([one.markerId, two.markerId].sort());
    expect(new Set(standing.map((a) => a.principalId)).size).toBe(2);
    // The second link minted a NEW record rather than inheriting the first's.
    expect(two.markerId).not.toBe(one.markerId);

    expect(proseOf(two.newContent)).toBe(DOC);
    expect(contentHash(two.newContent)).toBe(contentHash(DOC));
  });

  it("a member's decision removes neither a guest's nor another member's (I3)", () => {
    const g = approve(DOC, guest(LINK_ONE, "nonce-a"));
    const a = approve(g.newContent, ALICE);
    const b = approve(a.newContent, BOB, REQUEST_CHANGES);

    const standing = approvalsIn(b.newContent);
    expect(standing).toHaveLength(3);
    expect(standing.map((x) => x.id).sort()).toEqual([g.markerId, a.markerId, b.markerId].sort());

    // And Alice re-deciding takes out only her own.
    const again = approve(b.newContent, ALICE, REQUEST_CHANGES);
    const after = approvalsIn(again.newContent);
    expect(after).toHaveLength(3);
    expect(after.map((x) => x.id).sort()).toEqual([g.markerId, a.markerId, b.markerId].sort());
    expect(again.markerId).toBe(a.markerId);

    expect(proseOf(again.newContent)).toBe(DOC);
    expect(contentHash(again.newContent)).toBe(contentHash(DOC));
  });

  it("collapses three pre-existing duplicates for one key, inheriting the NEWEST one's id", () => {
    // Document order deliberately disagrees with time order: the newest
    // decision sits in the MIDDLE, so a naive "last in the file" rule fails.
    const seeded = docWith(
      handAuthored({ id: "a-oldest", principalId: "01ALICE", timestamp: "2026-09-01T10:00:00.000Z" }),
      handAuthored({ id: "a-newest", principalId: "01ALICE", timestamp: "2026-09-03T10:00:00.000Z" }),
      handAuthored({ id: "a-middle", principalId: "01ALICE", timestamp: "2026-09-02T10:00:00.000Z" })
    );
    expect(approvalsIn(seeded)).toHaveLength(3);

    const result = approve(seeded, ALICE, REQUEST_CHANGES);
    const standing = approvalsIn(result.newContent);

    expect(standing).toHaveLength(1);
    expect(standing[0]?.id).toBe("a-newest");
    expect(result.markerId).toBe("a-newest");
    expect((standing[0]?.payload as { decision?: string } | undefined)?.decision).toBe(
      "changes_requested"
    );

    expect(proseOf(result.newContent)).toBe(DOC);
    expect(contentHash(result.newContent)).toBe(contentHash(DOC));
  });

  it("an unparseable timestamp among the duplicates sorts oldest", () => {
    const seeded = docWith(
      handAuthored({ id: "a-dated", principalId: "01ALICE", timestamp: "2026-09-01T10:00:00.000Z" }),
      handAuthored({ id: "a-undated", principalId: "01ALICE", timestamp: "not-a-date" })
    );
    expect(approvalsIn(seeded)).toHaveLength(2);

    const result = approve(seeded, ALICE);
    expect(approvalsIn(result.newContent).map((a) => a.id)).toEqual(["a-dated"]);
    expect(contentHash(result.newContent)).toBe(contentHash(DOC));
  });

  // -------------------------------------------------------------------------
  // The key-less arm: an unstamped marker is nobody
  // -------------------------------------------------------------------------

  it("leaves an unstamped approval untouched, whoever decides", () => {
    const seeded = docWith(
      handAuthored({ id: "a-anonymous", timestamp: "2026-09-01T10:00:00.000Z", author: "Someone" })
    );
    expect(approvalsIn(seeded)).toHaveLength(1);
    expect(approvalsIn(seeded)[0]?.principalId).toBeUndefined();

    for (const stamp of [ALICE, guest(LINK_ONE, "nonce-a"), UNSTAMPED]) {
      const result = approve(seeded, stamp);
      const ids = approvalsIn(result.newContent).map((a) => a.id);
      expect(ids).toContain("a-anonymous");
      expect(ids).toHaveLength(2);
      expect(result.markerId).not.toBe("a-anonymous");
      expect(contentHash(result.newContent)).toBe(contentHash(DOC));
    }
  });

  it("an unstamped decider supersedes nothing — not even its own prior decision", () => {
    // Widens the old exact-`principalId` rule, under which `undefined ===
    // undefined` made two unstamped approvals supersede each other (spec D1
    // row 3: a marker that identifies nobody neither supersedes nor is
    // superseded).
    const first = approve(DOC, UNSTAMPED);
    const second = approve(first.newContent, UNSTAMPED, REQUEST_CHANGES);

    const standing = approvalsIn(second.newContent);
    expect(standing).toHaveLength(2);
    expect(second.markerId).not.toBe(first.markerId);
    expect(contentHash(second.newContent)).toBe(contentHash(DOC));
  });

  it("a malformed guest id names no link, so it supersedes nothing", () => {
    // `gl_<short>_<nonce>`: the link segment is not a 26-char ULID, so
    // `approvalReviewerKey` answers null rather than guessing.
    const malformed: AuthorStamp = {
      marker: { author: "Ghost", principalId: "gl_short_nonce", principalKind: "user" },
      commitAuthor: { name: "Ghost", email: "ghost@draftmesh.guest" },
      usedFallback: false,
    };
    const first = approve(DOC, malformed);
    const second = approve(first.newContent, malformed, REQUEST_CHANGES);

    expect(approvalsIn(second.newContent)).toHaveLength(2);
    expect(contentHash(second.newContent)).toBe(contentHash(DOC));
  });

  // -------------------------------------------------------------------------
  // Unchanged behaviour the plural removal must not break
  // -------------------------------------------------------------------------

  it("still resolves the open requests addressed to the approver while superseding", () => {
    const seededApproval = approve(DOC, ALICE);
    const asked = addRequest(seededApproval.newContent, ALICE_REF);
    expect(statusOf(asked.content, asked.marker.id)).toBe("open");

    const decided = approve(asked.content, ALICE, REQUEST_CHANGES);

    expect(decided.resolvedRequestIds).toEqual([asked.marker.id]);
    expect(statusOf(decided.newContent, asked.marker.id)).toBe("resolved");
    // Prior decision gone, its id inherited — both halves in the one call.
    const standing = approvalsIn(decided.newContent);
    expect(standing).toHaveLength(1);
    expect(standing[0]?.id).toBe(seededApproval.markerId);

    expect(proseOf(decided.newContent)).toBe(DOC);
    expect(contentHash(decided.newContent)).toBe(contentHash(asked.content));
  });

  it("applies plural removals and request rewrites in one back-to-front pass", () => {
    // Three duplicates INTERLEAVED with two open requests: every span edit is
    // computed in pre-edit coordinates, so an out-of-order application would
    // corrupt the later markers rather than fail loudly.
    let content = docWith(
      handAuthored({ id: "a-one", principalId: "01ALICE", timestamp: "2026-09-01T10:00:00.000Z" })
    );
    const askOne = addRequest(content, ALICE_REF);
    content = `${askOne.content}${handAuthored({ id: "a-two", principalId: "01ALICE", timestamp: "2026-09-02T10:00:00.000Z" })}\n`;
    const askTwo = addRequest(content, ALICE_REF);
    content = `${askTwo.content}${handAuthored({ id: "a-three", principalId: "01ALICE", timestamp: "2026-09-03T10:00:00.000Z" })}\n`;
    expect(approvalsIn(content)).toHaveLength(3);

    const result = approve(content, ALICE);

    expect(approvalsIn(result.newContent).map((a) => a.id)).toEqual(["a-three"]);
    expect(result.resolvedRequestIds.sort()).toEqual([askOne.marker.id, askTwo.marker.id].sort());
    expect(statusOf(result.newContent, askOne.marker.id)).toBe("resolved");
    expect(statusOf(result.newContent, askTwo.marker.id)).toBe("resolved");
    expect(parseMarkers(result.newContent).degradedCount).toBe(0);

    expect(proseOf(result.newContent)).toBe(DOC);
    expect(contentHash(result.newContent)).toBe(contentHash(DOC));
  });
});
