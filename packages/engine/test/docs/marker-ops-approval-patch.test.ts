/**
 * The PATCH rules for the two sign-off marker types.
 *
 * A decision record (`approval`) is PATCH-immutable: it mutates only through
 * POST /approvals' latest-wins replacement. A request (`approval_request`)
 * accepts ONLY a status flip and a reply — its payload is a server-stamped pin
 * and its assignee IS the ask.
 *
 * Every permitted request mutation is applied IN PLACE, so it can never move
 * the document's contentHash. That is not decoration: a hash-moving marker
 * write stales every approval pinned to the prose, and the generic
 * remove+re-splice path did exactly that (one padding newline per patch on an
 * EOF-appended marker).
 */
import { describe, it, expect } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import {
  computeAddMarker,
  computeApproval,
  computeDecideSuggestion,
  computePatchMarker,
} from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, ApprovalBody, PatchMarkerBody } from "../../src/docs/doc-store.js";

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

const ALICE_REF: PrincipalRef = { principalId: "01ALICE", name: "Alice" };
const BOB_REF: PrincipalRef = { principalId: "01BOB", name: "Bob" };

const APPROVE: ApprovalBody = { decision: "approved", baseVersionId: "v-base" };

/** The document shapes the padding-newline defect was reproduced on. */
const SHAPES = ["hello\n", "hello", "# T\n\npara\n"] as const;

function addRequest(
  content: string,
  assignedTo: PrincipalRef = ALICE_REF,
  over?: Partial<AddMarkerBody>
): { content: string; marker: Annotation } {
  const body = {
    type: "approval_request",
    baseVersionId: "v-base",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: {},
    assignedTo,
    ...over,
  } as AddMarkerBody;
  const result = computeAddMarker(content, body, BOB, "plan.md");
  if (!result.ok) throw new Error(`addRequest failed: ${result.code}`);
  return { content: result.newContent, marker: result.marker };
}

function addApproval(content: string, stamp: AuthorStamp = ALICE): { content: string; marker: Annotation } {
  const result = computeApproval(content, "plan.md", APPROVE, stamp);
  if (!result.ok) throw new Error(`approve failed: ${result.code}`);
  const marker = result.approvals[0];
  if (marker === undefined) throw new Error("approve produced no approval marker");
  return { content: result.newContent, marker };
}

function patch(content: string, id: string, input: Omit<PatchMarkerBody, "baseVersionId">) {
  return computePatchMarker(content, id, { baseVersionId: "v-base", ...input }, ALICE, "plan.md");
}

/** Everything that is NOT a DraftMesh marker span — the bytes contentHash covers. */
function proseOf(content: string): string {
  return content.replace(/<!-- @draftmesh.*?-->\n?/g, "");
}

function markerOf(content: string, id: string): Annotation {
  const found = parseMarkers(content).annotations.find((a) => a.id === id);
  if (found === undefined) throw new Error(`marker ${id} not found`);
  return found;
}

// ---------------------------------------------------------------------------
// RULE 1 — an approval marker is PATCH-immutable
// ---------------------------------------------------------------------------

describe("computePatchMarker: type 'approval' is immutable", () => {
  const cases: Array<[string, Omit<PatchMarkerBody, "baseVersionId">]> = [
    ["status", { status: "resolved" }],
    ["payload", { payload: { decision: "changes_requested", contentHash: "sha256:forged" } }],
    ["reply", { addReply: { text: "actually, no" } }],
    ["assignedTo", { assignedTo: BOB_REF }],
  ];

  for (const [label, input] of cases) {
    it(`refuses a ${label} patch`, () => {
      const seeded = addApproval("hello\n");
      const result = patch(seeded.content, seeded.marker.id, input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("bad_request");
      // Distinct enough that an operator can tell it from every other 400 on
      // this route.
      expect(result.detail).toMatch(/approval/i);
      expect(result.detail).toMatch(/immutable|POST \/approvals/i);
    });
  }

  it("refuses on EVERY document shape — the refusal precedes any content arithmetic", () => {
    for (const doc of SHAPES) {
      const seeded = addApproval(doc);
      const result = patch(seeded.content, seeded.marker.id, { status: "resolved" });
      expect(result.ok).toBe(false);
    }
  });

  it("still reports not_found for an unknown id, ahead of the type refusal", () => {
    const seeded = addApproval("hello\n");
    const result = patch(seeded.content, "c-nope", { status: "resolved" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------
// RULE 2 — a request accepts ONLY { status } and { addReply }
// ---------------------------------------------------------------------------

describe("computePatchMarker: an approval_request's payload and assignee are server-owned", () => {
  it("refuses a payload patch and names the field", () => {
    const seeded = addRequest("hello\n");
    const result = patch(seeded.content, seeded.marker.id, {
      payload: { contentHash: "sha256:forged", note: "re-pinned" },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("bad_request");
    expect(result.detail).toMatch(/payload/);
  });

  it("refuses an assignedTo patch and names the field", () => {
    const seeded = addRequest("hello\n");
    const result = patch(seeded.content, seeded.marker.id, { assignedTo: BOB_REF });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("bad_request");
    expect(result.detail).toMatch(/assignedTo/);
  });

  it("refuses an assignedTo CLEAR too — unassigning is not a cancel", () => {
    const seeded = addRequest("hello\n");
    const result = patch(seeded.content, seeded.marker.id, { assignedTo: null });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toMatch(/assignedTo/);
  });

  it("refuses an ECHOED payload — the field is refused on presence, not on difference", () => {
    const seeded = addRequest("hello\n");
    const result = patch(seeded.content, seeded.marker.id, { payload: seeded.marker.payload });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("bad_request");
  });
});

// ---------------------------------------------------------------------------
// RULE 3 — the permitted mutations are byte-stable
// ---------------------------------------------------------------------------

describe("computePatchMarker: an approval_request mutation never moves contentHash", () => {
  it("flips status in place on every document shape", () => {
    for (const doc of SHAPES) {
      const seeded = addRequest(doc);
      const before = contentHash(seeded.content);
      const result = patch(seeded.content, seeded.marker.id, { status: "resolved" });
      expect(result.ok).toBe(true);
      if (!result.ok || result.kind !== "write") throw new Error(`expected a write for ${JSON.stringify(doc)}`);
      expect(contentHash(result.newContent)).toBe(before);
      expect(proseOf(result.newContent)).toBe(doc);
      expect(markerOf(result.newContent, seeded.marker.id).status).toBe("resolved");
      // Not one byte longer than the status word it replaced.
      expect(result.newContent.length).toBe(
        seeded.content.length + "resolved".length - "open".length
      );
    }
  });

  it("flips status in place when the marker precedes an unterminated final root block", () => {
    const seeded = addRequest("hello");
    expect(seeded.content.endsWith("hello")).toBe(true);
    const result = patch(seeded.content, seeded.marker.id, { status: "resolved" });
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "write") return;
    expect(result.newContent.endsWith("hello")).toBe(true);
    expect(contentHash(result.newContent)).toBe(contentHash(seeded.content));
    expect(proseOf(result.newContent)).toBe("hello");
  });

  it("flips status in place when the NEXT bytes are another marker", () => {
    const first = addRequest("hello\n", ALICE_REF);
    const second = addRequest(first.content, BOB_REF);
    const before = contentHash(second.content);
    const result = patch(second.content, first.marker.id, { status: "resolved" });
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "write") return;
    expect(contentHash(result.newContent)).toBe(before);
    expect(proseOf(result.newContent)).toBe("hello\n");
    // The untouched sibling keeps its bytes and its place.
    expect(markerOf(result.newContent, second.marker.id).status).toBe("open");
  });

  it("adds a reply in place", () => {
    for (const doc of SHAPES) {
      const seeded = addRequest(doc);
      const before = contentHash(seeded.content);
      const result = patch(seeded.content, seeded.marker.id, { addReply: { text: "on it" } });
      expect(result.ok).toBe(true);
      if (!result.ok || result.kind !== "write") throw new Error(`expected a write for ${JSON.stringify(doc)}`);
      expect(contentHash(result.newContent)).toBe(before);
      expect(proseOf(result.newContent)).toBe(doc);
      const updated = markerOf(result.newContent, seeded.marker.id);
      expect(updated.replies).toHaveLength(1);
      expect(updated.replies[0]!.text).toBe("on it");
      expect(updated.replies[0]!.author).toBe("Alice");
      expect(updated.replies[0]!.principalId).toBe("01ALICE");
    }
  });

  it("adds a reply in place on a request that already carries one", () => {
    const seeded = addRequest("hello\n");
    const first = patch(seeded.content, seeded.marker.id, { addReply: { text: "one" } });
    if (!first.ok || first.kind !== "write") throw new Error("first reply failed");
    const second = patch(first.newContent, seeded.marker.id, { addReply: { text: "two" } });
    if (!second.ok || second.kind !== "write") throw new Error("second reply failed");
    expect(contentHash(second.newContent)).toBe(contentHash(seeded.content));
    expect(markerOf(second.newContent, seeded.marker.id).replies.map((r) => r.text)).toEqual([
      "one",
      "two",
    ]);
  });

  it("survives four status alternations with the prose byte-identical", () => {
    for (const doc of SHAPES) {
      const seeded = addRequest(doc);
      let content = seeded.content;
      for (const status of ["resolved", "open", "resolved", "open"] as const) {
        const result = patch(content, seeded.marker.id, { status });
        expect(result.ok).toBe(true);
        if (!result.ok || result.kind !== "write") throw new Error("flip failed");
        content = result.newContent;
        expect(proseOf(content)).toBe(doc);
        expect(contentHash(content)).toBe(contentHash(seeded.content));
      }
      // Back where it started, and byte-for-byte so: an even number of flips
      // that grew the document would be the padding defect returning.
      expect(content).toBe(seeded.content);
    }
  });

  it("is a no-op when the status already matches", () => {
    const seeded = addRequest("hello\n");
    const result = patch(seeded.content, seeded.marker.id, { status: "open" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.kind).toBe("noop");
  });
});

// ---------------------------------------------------------------------------
// RULE 4 — the re-serialization is raw, not a typed rebuild
// ---------------------------------------------------------------------------

describe("computePatchMarker: unknown payload keys survive a status flip", () => {
  /** A hand-authored request carrying payload keys the server never stamps. */
  function handAuthored(doc: string): string {
    const envelope = {
      type: "approval_request",
      id: "c-HANDMADE",
      author: "Bob",
      principalId: "01BOB",
      principalKind: "user",
      status: "open",
      assignedTo: { principalId: "01ALICE", name: "Alice" },
      payload: {
        contentHash: contentHash(doc),
        note: "please sign off",
        severity: "blocking",
        policyRef: "SEC-114",
      },
    };
    const marker = `<!-- @draftmesh${JSON.stringify(envelope)} -->`;
    return doc.endsWith("\n") || doc === "" ? `${doc}${marker}\n` : `${doc}${marker}`;
  }

  it("keeps severity and policyRef verbatim across the flip", () => {
    const content = handAuthored("hello\n");
    const result = patch(content, "c-HANDMADE", { status: "resolved" });
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "write") return;
    expect(result.newContent).toContain('"severity":"blocking"');
    expect(result.newContent).toContain('"policyRef":"SEC-114"');
    expect(result.newContent).toContain('"status":"resolved"');
    expect(contentHash(result.newContent)).toBe(contentHash(content));
  });

  // THE discriminating case for "raw envelope, not typed rebuild". Grepping
  // for the two surviving payload keys would also pass under a weaker fix that
  // only splices the raw PAYLOAD back into a typed re-serialization. Round-
  // tripping a hand-authored envelope to the byte proves the whole envelope is
  // carried verbatim: a typed rebuild would normalize key order (assignedTo
  // and payload are emitted in serializeMarker's order, not the author's) and
  // drop anything the validator does not model.
  it("round-trips a hand-authored envelope BYTE-IDENTICALLY across a flip and back", () => {
    const content = handAuthored("hello\n");
    const flipped = patch(content, "c-HANDMADE", { status: "resolved" });
    if (!flipped.ok || flipped.kind !== "write") throw new Error("flip failed");
    // Exactly the status word changed — nothing reordered, nothing dropped.
    expect(flipped.newContent.length).toBe(content.length + "resolved".length - "open".length);
    const back = patch(flipped.newContent, "c-HANDMADE", { status: "open" });
    if (!back.ok || back.kind !== "write") throw new Error("flip back failed");
    expect(back.newContent).toBe(content);
  });

  it("keeps them across a reply too", () => {
    const content = handAuthored("hello\n");
    const result = patch(content, "c-HANDMADE", { addReply: { text: "looking now" } });
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== "write") return;
    expect(result.newContent).toContain('"severity":"blocking"');
    expect(result.newContent).toContain('"policyRef":"SEC-114"');
    expect(contentHash(result.newContent)).toBe(contentHash(content));
  });

  it("keeps them across computeApproval's auto-resolution", () => {
    const content = handAuthored("hello\n");
    const result = computeApproval(content, "plan.md", APPROVE, ALICE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.resolvedRequestIds).toEqual(["c-HANDMADE"]);
    expect(result.newContent).toContain('"severity":"blocking"');
    expect(result.newContent).toContain('"policyRef":"SEC-114"');
    expect(contentHash(result.newContent)).toBe(contentHash(content));
  });

  it("a reply whose text would close the HTML comment is refused, not written", () => {
    const seeded = addRequest("hello\n");
    const result = patch(seeded.content, seeded.marker.id, { addReply: { text: "no --> yes" } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("bad_request");
  });
});

// ---------------------------------------------------------------------------
// Issue #887 spec D10.2 — the reviewer-seat stamp on a decision
// ---------------------------------------------------------------------------

describe("computeApproval: the reviewer-seat stamp (issue #887 D10.2)", () => {
  const DOC = "# Plan\n\nShip the thing.\n";

  function decide(
    content: string,
    stamp: AuthorStamp,
    opts?: Parameters<typeof computeApproval>[4],
    body: ApprovalBody = APPROVE
  ) {
    const result = computeApproval(content, "plan.md", body, stamp, opts);
    if (!result.ok) throw new Error(`approve failed: ${result.code}`);
    return result;
  }

  function approvalBy(content: string, principalId: string): Annotation {
    const found = parseMarkers(content).annotations.find(
      (a) => a.type === "approval" && a.principalId === principalId
    );
    if (found === undefined) throw new Error(`no approval by ${principalId}`);
    return found;
  }

  function seatOf(a: Annotation): unknown {
    return (a.payload as { seat?: unknown }).seat;
  }

  it("writes seat:\"reviewer\" into the payload when the host passes it", () => {
    const decided = decide(DOC, BOB, { seat: "reviewer" });
    const marker = approvalBy(decided.newContent, "01BOB");
    expect(seatOf(marker)).toBe("reviewer");
    // In the bytes, not just the typed view — a reader of the raw file (another
    // editor, the parser on a different host) sees the same stamp.
    expect(decided.newContent).toContain('"seat":"reviewer"');
    // A marker-only op: the stamp never moves the pinned hash.
    expect(decided.contentHash).toBe(contentHash(DOC));
  });

  it("writes NO seat field when none is passed (an author, the local daemon, a guest)", () => {
    for (const opts of [undefined, {}, { docVersionId: "v-doc" }]) {
      const decided = decide(DOC, ALICE, opts);
      expect(seatOf(approvalBy(decided.newContent, "01ALICE"))).toBeUndefined();
      expect(decided.newContent).not.toContain('"seat"');
    }
  });

  it("stamps a changes_requested decision too — the seat is a fact about the decider", () => {
    const decided = decide(DOC, BOB, { seat: "reviewer" }, {
      decision: "changes_requested",
      baseVersionId: "v-base",
    });
    const marker = approvalBy(decided.newContent, "01BOB");
    expect((marker.payload as { decision: string }).decision).toBe("changes_requested");
    expect(seatOf(marker)).toBe("reviewer");
  });

  it("survives another reviewer's later decision on the same document (supersession never crosses keys)", () => {
    const byBob = decide(DOC, BOB, { seat: "reviewer" });
    const byAlice = decide(byBob.newContent, ALICE);
    expect(seatOf(approvalBy(byAlice.newContent, "01BOB"))).toBe("reviewer");
    expect(seatOf(approvalBy(byAlice.newContent, "01ALICE"))).toBeUndefined();
  });

  it("is point in time: the same reviewer re-deciding without the stamp writes an unstamped decision", () => {
    const stamped = decide(DOC, BOB, { seat: "reviewer" });
    const restamped = decide(stamped.newContent, BOB, { seat: "reviewer" });
    expect(seatOf(approvalBy(restamped.newContent, "01BOB"))).toBe("reviewer");
    // e.g. Bob was upgraded to an author seat between the two decisions.
    const upgraded = decide(restamped.newContent, BOB);
    const approvals = parseMarkers(upgraded.newContent).annotations.filter(
      (a) => a.type === "approval"
    );
    expect(approvals).toHaveLength(1);
    expect(seatOf(approvals[0]!)).toBeUndefined();
  });

  it("is kept when the decision also resolves a request addressed to the reviewer", () => {
    const seeded = addRequest(DOC, BOB_REF);
    const decided = decide(seeded.content, BOB, { seat: "reviewer" });
    expect(decided.resolvedRequestIds).toEqual([seeded.marker.id]);
    expect(markerOf(decided.newContent, seeded.marker.id).status).toBe("resolved");
    expect(seatOf(approvalBy(decided.newContent, "01BOB"))).toBe("reviewer");
  });

  it("survives a later patchMarker on another marker of the same document (request status flip, reply, comment)", () => {
    const withRequest = addRequest(DOC, ALICE_REF);
    const decided = decide(withRequest.content, BOB, { seat: "reviewer" });
    const stampedBytes = decided.newContent.match(/<!-- @draftmesh\{[^\n]*"seat":"reviewer"[^\n]*?-->/)?.[0];
    expect(stampedBytes).toBeDefined();

    const flipped = patch(decided.newContent, withRequest.marker.id, { status: "resolved" });
    if (!flipped.ok || flipped.kind !== "write") throw new Error("request flip failed");
    const replied = patch(flipped.newContent, withRequest.marker.id, { addReply: { text: "noted" } });
    if (!replied.ok || replied.kind !== "write") throw new Error("request reply failed");

    const comment = computeAddMarker(
      replied.newContent,
      {
        type: "comment",
        baseVersionId: "v-base",
        anchor: { quote: "Ship the thing.", spliceByteOffset: replied.newContent.indexOf("Ship") },
        payload: { text: "Which thing?" },
      } as AddMarkerBody,
      ALICE,
      "plan.md"
    );
    if (!comment.ok) throw new Error(`comment failed: ${comment.code}`);
    const resolvedComment = patch(comment.newContent, comment.marker.id, { status: "resolved" });
    if (!resolvedComment.ok || resolvedComment.kind !== "write") throw new Error("comment patch failed");

    // Byte-identical: the reviewer's decision envelope is untouched by every
    // patch of its neighbours.
    expect(resolvedComment.newContent).toContain(stampedBytes!);
    expect(seatOf(approvalBy(resolvedComment.newContent, "01BOB"))).toBe("reviewer");
  });

  it("survives a decideSuggestion rewrite of the same document", () => {
    const decided = decide(DOC, BOB, { seat: "reviewer" });
    const suggestion = computeAddMarker(
      decided.newContent,
      {
        type: "suggestion",
        baseVersionId: "v-base",
        anchor: { quote: "Ship the thing.", spliceByteOffset: decided.newContent.indexOf("Ship") },
        payload: { op: "replace", replacement: "Ship the other thing." },
      } as AddMarkerBody,
      ALICE,
      "plan.md"
    );
    if (!suggestion.ok) throw new Error(`suggestion failed: ${suggestion.code}`);
    for (const action of ["accept", "reject"] as const) {
      const outcome = computeDecideSuggestion(suggestion.newContent, suggestion.marker.id, action, ALICE);
      if (!outcome.ok) throw new Error(`decide ${action} failed: ${outcome.code}`);
      expect(seatOf(approvalBy(outcome.newContent, "01BOB"))).toBe("reviewer");
    }
  });
});
