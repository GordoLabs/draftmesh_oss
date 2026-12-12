/**
 * approval_request semantics: a doc-level obligation the SERVER pins, and the
 * auto-resolution a decision performs on the requests addressed to the
 * decider. Both halves are marker-only ops, so every case here also asserts
 * the document's contentHash did not move.
 */
import { describe, it, expect } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { Annotation, ApprovalRequestPayload, PrincipalRef } from "@draftmesh/contracts";
import {
  addresseeLooksLikeAgent,
  computeAddMarker,
  computeApproval,
} from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import { stripMarkers } from "../../src/docs/strip-markers.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, ApprovalBody } from "../../src/docs/doc-store.js";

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
/** The supplied-author agent path: named, but carrying no principalId. */
const UNIDENTIFIED_ALICE: AuthorStamp = {
  marker: { author: "Alice", principalKind: "agent" },
  commitAuthor: { name: "Alice", email: "alice@draftmesh.agent" },
  usedFallback: false,
};

const ALICE_REF: PrincipalRef = { principalId: "01ALICE", name: "Alice" };

function requestBody(assignedTo: PrincipalRef | undefined, over?: Partial<AddMarkerBody>): AddMarkerBody {
  return {
    type: "approval_request",
    baseVersionId: "v-base",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: {},
    ...(assignedTo !== undefined ? { assignedTo } : {}),
    ...over,
  } as AddMarkerBody;
}

const APPROVE: ApprovalBody = { decision: "approved", baseVersionId: "v-base" };

/** Add a request by `stamp`, failing the test rather than the type-narrowing. */
function addRequest(content: string, assignedTo: PrincipalRef, stamp: AuthorStamp = BOB): { content: string; marker: Annotation } {
  const result = computeAddMarker(content, requestBody(assignedTo), stamp, "plan.md");
  if (!result.ok) throw new Error(`addRequest failed: ${result.code}`);
  return { content: result.newContent, marker: result.marker };
}

function approve(content: string, stamp: AuthorStamp, body: ApprovalBody = APPROVE) {
  const result = computeApproval(content, "plan.md", body, stamp);
  if (!result.ok) throw new Error(`approve failed: ${result.code}`);
  return result;
}

function statusOf(content: string, id: string): string | undefined {
  return parseMarkers(content).annotations.find((a) => a.id === id)?.status;
}

describe("computeAddMarker: approval_request", () => {
  it("stamps the server's contentHash and DISCARDS the client's pin", () => {
    const doc = "alpha beta\n";
    const result = computeAddMarker(
      doc,
      requestBody(ALICE_REF, {
        payload: { contentHash: "sha256:client-supplied", versionId: "v-client", note: "please sign off" },
      }),
      BOB,
      "plan.md"
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const payload = result.marker.payload as ApprovalRequestPayload;
    expect(payload.contentHash).toBe(contentHash(doc));
    // baseVersionId, never the client's payload.versionId — audit only.
    expect(payload.versionId).toBe("v-base");
    expect(payload.note).toBe("please sign off");
  });

  // Issue #469: the requester's due date survives the server stamp (unlike the
  // pin, it is theirs to set) and lands in the serialized envelope.
  it("carries the requester's dueDate through into the written marker", () => {
    const doc = "alpha beta\n";
    const result = computeAddMarker(
      doc,
      requestBody(ALICE_REF, { payload: { note: "by Thursday", dueDate: "2026-10-01" } }),
      BOB,
      "plan.md"
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.marker.payload as ApprovalRequestPayload).dueDate).toBe("2026-10-01");
    const reparsed = parseMarkers(result.newContent).annotations.find((a) => a.id === result.marker.id);
    expect((reparsed?.payload as ApprovalRequestPayload).dueDate).toBe("2026-10-01");
  });

  it("refuses a dueDate that is not a real calendar date", () => {
    for (const dueDate of ["2026-02-30", "2026-13-01", "Thursday", "2026-1-1", ""]) {
      const result = computeAddMarker(
        "alpha\n",
        requestBody(ALICE_REF, { payload: { dueDate } }),
        BOB,
        "plan.md"
      );
      expect(result.ok, dueDate).toBe(false);
      if (!result.ok) expect(result.code).toBe("bad_request");
    }
  });

  it("ignores the anchor entirely — no quote is persisted", () => {
    const doc = "alpha beta\n";
    const result = computeAddMarker(
      doc,
      requestBody(ALICE_REF, { anchor: { quote: "alpha", spliceByteOffset: 5 } }),
      BOB,
      "plan.md"
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marker.anchor).toBeUndefined();
    // Appended at EOF, not spliced after the quote.
    expect(result.marker.spliceByteOffset).toBe(doc.length);
  });

  it("places a standalone request without changing prose or contentHash", () => {
    for (const doc of ["", "hello", "hello\n", "para one\n\npara two"]) {
      const result = computeAddMarker(doc, requestBody(ALICE_REF), BOB, "plan.md");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(stripMarkers(result.newContent)).toBe(doc);
      expect(contentHash(result.newContent)).toBe(contentHash(doc));
    }
  });

  it("places before the final root block without a final newline, and at safe EOF with one", () => {
    const beforeRoot = computeAddMarker("hello", requestBody(ALICE_REF), BOB, "plan.md");
    expect(beforeRoot.ok).toBe(true);
    if (beforeRoot.ok) {
      expect(beforeRoot.marker.spliceByteOffset).toBe(0);
      expect(beforeRoot.newContent.endsWith("hello")).toBe(true);
    }

    const padded = computeAddMarker("hello\n", requestBody(ALICE_REF), BOB, "plan.md");
    expect(padded.ok).toBe(true);
    if (padded.ok) {
      expect(padded.marker.spliceByteOffset).toBe("hello\n".length);
      expect(padded.newContent.endsWith("-->\n")).toBe(true);
    }
  });

  it("rejects a request with no assignee", () => {
    const result = computeAddMarker("hello\n", requestBody(undefined), BOB, "plan.md");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("bad_request");
  });

  it("rejects a scoped (section-windowed) request", () => {
    const doc = "alpha beta\n";
    const result = computeAddMarker(doc, requestBody(ALICE_REF), BOB, "plan.md", {
      searchWindow: { start: 0, end: doc.length },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("resolution_invalid");
  });

  it("still refuses a format that carries no markers", () => {
    const result = computeAddMarker('{"a":1}', requestBody(ALICE_REF), BOB, "data.json");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported_format");
  });
});

describe("computeApproval: resolving the requests addressed to the decider", () => {
  it("resolves an open request assigned to the approver and reports its id", () => {
    const seeded = addRequest("alpha beta\n", ALICE_REF);
    const result = approve(seeded.content, ALICE);
    expect(result.resolvedRequestIds).toEqual([seeded.marker.id]);
    expect(statusOf(result.newContent, seeded.marker.id)).toBe("resolved");
    expect(contentHash(result.newContent)).toBe(contentHash(seeded.content));
  });

  it("changes_requested resolves too — 'not yet' is an answer", () => {
    const seeded = addRequest("alpha beta\n", ALICE_REF);
    const result = approve(seeded.content, ALICE, {
      decision: "changes_requested",
      baseVersionId: "v-base",
    });
    expect(result.resolvedRequestIds).toEqual([seeded.marker.id]);
    expect(statusOf(result.newContent, seeded.marker.id)).toBe("resolved");
  });

  it("leaves another principal's request open", () => {
    const seeded = addRequest("alpha beta\n", { principalId: "01BOB", name: "Bob" });
    const result = approve(seeded.content, ALICE);
    expect(result.resolvedRequestIds).toEqual([]);
    expect(statusOf(result.newContent, seeded.marker.id)).toBe("open");
  });

  it("#274: resolves a request addressed to one of the approver's ALIASES — the roster's row id beside the stamp id", () => {
    const seeded = addRequest("alpha beta\n", { principalId: "01ALICEROW", name: "Alice" });
    // Without the alias the ask names somebody else, and stays open.
    const stampOnly = computeApproval(seeded.content, "plan.md", APPROVE, ALICE);
    if (!stampOnly.ok) throw new Error(stampOnly.code);
    expect(stampOnly.resolvedRequestIds).toEqual([]);

    const result = computeApproval(seeded.content, "plan.md", APPROVE, ALICE, { aliases: ["01ALICEROW"] });
    if (!result.ok) throw new Error(result.code);
    expect(result.resolvedRequestIds).toEqual([seeded.marker.id]);
    expect(statusOf(result.newContent, seeded.marker.id)).toBe("resolved");
    // The decision record itself is stamped with the stamp id alone.
    expect(parseMarkers(result.newContent).annotations.find((a) => a.type === "approval")?.principalId).toBe("01ALICE");
    expect(contentHash(result.newContent)).toBe(contentHash(seeded.content));
  });

  it("leaves an already-resolved request untouched and out of the reported ids", () => {
    const seeded = addRequest("alpha beta\n", ALICE_REF);
    const first = approve(seeded.content, ALICE);
    expect(first.resolvedRequestIds).toEqual([seeded.marker.id]);
    const second = approve(first.newContent, ALICE);
    expect(second.resolvedRequestIds).toEqual([]);
    expect(statusOf(second.newContent, seeded.marker.id)).toBe("resolved");
  });

  it("matches a name-only assignee case-insensitively", () => {
    const seeded = addRequest("alpha beta\n", { name: "alice" });
    const result = approve(seeded.content, ALICE);
    expect(result.resolvedRequestIds).toEqual([seeded.marker.id]);
  });

  it("an approver with no principalId cannot answer an id-addressed request, but can answer a name-only one", () => {
    // Same display name on both sides — only the ref's principalId decides.
    const byId = addRequest("alpha beta\n", ALICE_REF);
    const idResult = approve(byId.content, UNIDENTIFIED_ALICE);
    expect(idResult.resolvedRequestIds).toEqual([]);
    expect(statusOf(idResult.newContent, byId.marker.id)).toBe("open");

    const byName = addRequest("alpha beta\n", { name: "Alice" });
    const nameResult = approve(byName.content, UNIDENTIFIED_ALICE);
    expect(nameResult.resolvedRequestIds).toEqual([byName.marker.id]);
  });

  it("resolves every open request addressed to the approver in one decision", () => {
    const first = addRequest("alpha beta\n", ALICE_REF);
    const second = addRequest(first.content, { name: "Alice" });
    const third = addRequest(second.content, { principalId: "01BOB", name: "Bob" });
    const result = approve(third.content, ALICE);
    expect(result.resolvedRequestIds.sort()).toEqual([first.marker.id, second.marker.id].sort());
    expect(statusOf(result.newContent, third.marker.id)).toBe("open");
    expect(contentHash(result.newContent)).toBe(contentHash(third.content));
  });

  // The edit plan drops the approver's PRIOR decision and rewrites each
  // resolved request; applying those out of order would corrupt the later
  // spans, so both relative orderings have to hold.
  it("holds when the request sits AFTER the replaced prior approval", () => {
    const first = approve("alpha beta\n", ALICE); // prior decision, appended first
    const seeded = addRequest(first.newContent, ALICE_REF);
    expect(seeded.marker.spliceByteOffset).toBeGreaterThan(
      parseMarkers(seeded.content).annotations.find((a) => a.type === "approval")!.spliceByteOffset
    );
    const second = approve(seeded.content, ALICE);
    expect(second.resolvedRequestIds).toEqual([seeded.marker.id]);
    expect(statusOf(second.newContent, seeded.marker.id)).toBe("resolved");
    expect(second.approvals).toHaveLength(1);
    expect(contentHash(second.newContent)).toBe(contentHash(seeded.content));
  });

  it("holds when the request sits BEFORE the replaced prior approval", () => {
    const seeded = addRequest("alpha beta\n", ALICE_REF);
    const first = approve(seeded.content, ALICE); // prior decision, appended after the request
    // The first decision already resolved it; re-open by hand so the second
    // decision has a live request BEFORE its own prior approval span.
    const reopened = first.newContent.replace('"status":"resolved"', '"status":"open"');
    expect(statusOf(reopened, seeded.marker.id)).toBe("open");
    const second = approve(reopened, ALICE);
    expect(second.resolvedRequestIds).toEqual([seeded.marker.id]);
    expect(statusOf(second.newContent, seeded.marker.id)).toBe("resolved");
    expect(second.approvals).toHaveLength(1);
    expect(contentHash(second.newContent)).toBe(contentHash(reopened));
  });

  it("keeps the prose byte-identical across a resolving decision", () => {
    const doc = "alpha beta\n\nsecond para\n";
    const seeded = addRequest(doc, ALICE_REF);
    const result = approve(seeded.content, ALICE);
    const prose = result.newContent.replace(/<!-- @draftmesh.*?-->\n?/g, "");
    expect(prose).toBe(doc);
  });
});

// Phase 4 lifts #1170: a person OR an agent may be asked to sign off. The
// agent check survives as `addresseeLooksLikeAgent`, used only to validate a
// marker's `requires` (marker-requires.test.ts).
describe("computeAddMarker: approval_request accepts an agent addressee (Phase 4, #1170 lifted)", () => {
  const GAUGE: AuthorStamp = {
    marker: { author: "Gauge", principalId: "01GAUGEAGENT", principalKind: "agent" },
    commitAuthor: { name: "Gauge", email: "gauge@draftmesh.agent" },
    usedFallback: false,
  };
  const accepted = (assignedTo: PrincipalRef, stamp: AuthorStamp = BOB) => {
    const result = computeAddMarker("alpha beta\n", requestBody(assignedTo), stamp, "plan.md");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marker.assignedTo).toEqual(assignedTo);
    expect(result.marker.requires).toBeUndefined();
  };

  it("accepts the agent kind hint", () => {
    accepted({ name: "Sprocket", principalId: "01SPROCKET", principalKind: "agent" });
  });

  it("accepts the local door's agent- ids and an API token's stamp id", () => {
    accepted({ name: "Aria", principalId: "agent-aria" });
    accepted({ name: "CI token", principalId: "apitoken-01TOKEN" });
  });

  it("accepts an agent addressing itself, by its own (ULID) id", () => {
    accepted({ name: "Gauge", principalId: "01GAUGEAGENT" }, GAUGE);
  });

  it("lets an agent ask a person, and a person ask by name only", () => {
    accepted(ALICE_REF, GAUGE);
    accepted({ name: "Raj" });
  });

  it("the pure predicate reads a user stamp's own id as a person", () => {
    expect(addresseeLooksLikeAgent({ principalId: "01BOB" }, BOB.marker)).toBe(false);
    expect(addresseeLooksLikeAgent({ principalId: "01GAUGEAGENT" }, GAUGE.marker)).toBe(true);
    expect(addresseeLooksLikeAgent({ principalId: "agent-aria" }, BOB.marker)).toBe(true);
    expect(addresseeLooksLikeAgent({ name: "Raj" } as PrincipalRef, BOB.marker)).toBe(false);
  });
});
