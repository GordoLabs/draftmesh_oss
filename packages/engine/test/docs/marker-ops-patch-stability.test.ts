/**
 * Ordinary PATCH-by-id is an envelope rewrite. Issue #84 first required
 * byte-stable prose; issue #835 closes the remaining drift by requiring the
 * target to keep its exact position and surrounding bytes too.
 */
import { describe, it, expect } from "vitest";
import { commentEndAt, parseMarkers } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import { computeAddMarker, computePatchMarker } from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, PatchMarkerBody } from "../../src/docs/doc-store.js";

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};

function addComment(content: string, quote: string, spliceByteOffset = 0): { content: string; marker: Annotation } {
  const body = {
    type: "comment",
    baseVersionId: "v-base",
    anchor: { quote, spliceByteOffset },
    payload: { text: "first thoughts" },
  } as AddMarkerBody;
  const result = computeAddMarker(content, body, ALICE, "doc.md");
  if (!result.ok) throw new Error(`addComment failed: ${result.code}`);
  return { content: result.newContent, marker: result.marker };
}

function patch(content: string, markerId: string, body: PatchMarkerBody): string {
  const result = computePatchMarker(content, markerId, body, ALICE, "doc.md");
  if (!result.ok) throw new Error(`patch failed: ${result.code}`);
  if (result.kind !== "write") throw new Error("expected a write");
  return result.newContent;
}

function expectOnlyEnvelopeChanged(before: string, after: string, markerId: string): void {
  const oldMarker = parseMarkers(before).annotations.find((marker) => marker.id === markerId);
  const newMarker = parseMarkers(after).annotations.find((marker) => marker.id === markerId);
  expect(oldMarker).toBeDefined();
  expect(newMarker).toBeDefined();
  if (oldMarker === undefined || newMarker === undefined) return;

  const oldEnd = commentEndAt(before, oldMarker.spliceByteOffset);
  const newEnd = commentEndAt(after, newMarker.spliceByteOffset);
  expect(oldEnd).toBeGreaterThan(-1);
  expect(newEnd).toBeGreaterThan(-1);
  expect(newMarker.spliceByteOffset).toBe(oldMarker.spliceByteOffset);
  expect(after.slice(0, newMarker.spliceByteOffset)).toBe(before.slice(0, oldMarker.spliceByteOffset));
  expect(after.slice(newEnd)).toBe(before.slice(oldEnd));
}

describe("issue #84: repeated PATCH of an ordinary marker is byte-stable", () => {
  it("a comment in a blank-line sandwich gains no prose bytes across patches", () => {
    // The exact repro shape from the issue: the marker's own-line placement
    // lands it inside the "\n\n" separating two paragraphs.
    const doc = "para one\n\npara two\n";
    const added = addComment(doc, "para one");
    const hash0 = contentHash(added.content);
    const len0 = added.content.length;

    let current = added.content;
    for (let i = 0; i < 5; i++) {
      current = patch(current, added.marker.id, { baseVersionId: "v-base", addReply: { text: `reply ${i}` } });
      // Each patch grows the document only by the reply's own envelope bytes;
      // the PROSE — everything the hasher sees — must not move at all.
      expect(contentHash(current)).toBe(hash0);
    }

    // Resolving is a marker-only op too.
    current = patch(current, added.marker.id, { baseVersionId: "v-base", status: "resolved" });
    expect(contentHash(current)).toBe(hash0);

    // Belt: the blank-line gap itself survived verbatim (the pre-fix defect
    // was +1 "\n" of prose per patch, which this would catch even if the
    // hasher's span-stripping rules ever changed).
    expect(current).toContain("para one\n");
    expect(current).toContain("\n\npara two\n");
    expect(current.length).toBeGreaterThan(len0); // replies did land
  });

  it("a status-only patch of an unmoved sandwiched comment is a byte-identical no-move", () => {
    const doc = "alpha\n\nbeta\n";
    const added = addComment(doc, "alpha");

    const once = patch(added.content, added.marker.id, { baseVersionId: "v-base", status: "resolved" });
    const twice = patch(once, added.marker.id, { baseVersionId: "v-base", status: "open" });
    const thrice = patch(twice, added.marker.id, { baseVersionId: "v-base", status: "resolved" });

    // Flipping status back and forth must oscillate between exactly two byte
    // strings — any residue would compound forever.
    expect(thrice).toBe(once);
    expect(contentHash(once)).toBe(contentHash(added.content));
    expect(contentHash(twice)).toBe(contentHash(added.content));
  });
});

describe("issue #835: ordinary PATCH rewrites only its target envelope", () => {
  it("keeps a recurring-quote comment on the passage where it was created", () => {
    const plain = ["A", "B", "Z"].map((name) => `## ${name}\n\nSame line.\n`).join("\n");
    const added = addComment(plain, "Same line.", plain.indexOf("## B") + 7);
    const markerAt = parseMarkers(added.content).annotations[0]!.spliceByteOffset;
    const patched = patch(added.content, added.marker.id, {
      baseVersionId: "v-base",
      addReply: { text: "keep this with its passage" },
    });

    expectOnlyEnvelopeChanged(added.content, patched, added.marker.id);
    expect(parseMarkers(patched).annotations[0]!.spliceByteOffset).toBe(markerAt);
  });

  it("does not reorder co-located markers when the earlier envelope is patched", () => {
    const first = addComment("Same line.\n", "Same line.");
    const second = addComment(first.content, "Same line.");
    const beforeOrder = parseMarkers(second.content).annotations.map((marker) => marker.id);
    const patched = patch(second.content, beforeOrder[0]!, {
      baseVersionId: "v-base",
      status: "resolved",
    });

    expectOnlyEnvelopeChanged(second.content, patched, beforeOrder[0]!);
    expect(parseMarkers(patched).annotations.map((marker) => marker.id)).toEqual(beforeOrder);
  });

  it("preserves an unterminated EOF and every byte around the envelope", () => {
    const added = addComment("Title\n", "Title");
    const unterminated = added.content.endsWith("\n") ? added.content.slice(0, -1) : added.content;
    expect(unterminated.endsWith("-->")).toBe(true);

    const patched = patch(unterminated, added.marker.id, {
      baseVersionId: "v-base",
      addReply: { text: "still no final newline" },
    });

    expectOnlyEnvelopeChanged(unterminated, patched, added.marker.id);
    expect(patched.endsWith("-->")).toBe(true);
  });

  it("preserves accepted unknown payload fields on an unrelated patch", () => {
    const added = addComment("Alpha.\n", "Alpha");
    // The payload opens with its text; the #741 D13 context stamp follows it.
    const extended = added.content.replace(
      '"payload":{"text":"first thoughts"',
      '"payload":{"text":"first thoughts","severity":"blocking","policyRef":"SEC-835"',
    );
    expect(extended).not.toBe(added.content);
    expect(parseMarkers(extended).annotations).toHaveLength(1);

    const patched = patch(extended, added.marker.id, {
      baseVersionId: "v-base",
      status: "resolved",
    });

    expectOnlyEnvelopeChanged(extended, patched, added.marker.id);
    expect(patched).toContain('"severity":"blocking"');
    expect(patched).toContain('"policyRef":"SEC-835"');
  });

  it("a reply's context re-stamp (#741 D13) keeps accepted unknown payload fields", () => {
    const added = addComment("Alpha.\n", "Alpha");
    const extended = added.content.replace(
      '"payload":{"text":"first thoughts"',
      '"payload":{"text":"first thoughts","severity":"blocking"',
    );
    const patched = patch(extended, added.marker.id, {
      baseVersionId: "v-after",
      addReply: { text: "noted" },
    });

    expectOnlyEnvelopeChanged(extended, patched, added.marker.id);
    expect(patched).toContain('"severity":"blocking"');
    expect(patched).toContain('"versionId":"v-after"');
    expect(patched).toContain('"blockHash":"sha256:');
  });

  it("keeps reply attribution and group mentions while preserving outside bytes", () => {
    const added = addComment("Alpha.\n", "Alpha");
    const patched = patch(added.content, added.marker.id, {
      baseVersionId: "v-base",
      addReply: { text: "Legal should review.", mentions: [{ name: "Legal", groupId: "g-legal" }] },
    });

    expectOnlyEnvelopeChanged(added.content, patched, added.marker.id);
    const reply = parseMarkers(patched).annotations[0]!.replies[0];
    expect(reply).toMatchObject({
      author: "Alice",
      principalId: "01ALICE",
      principalKind: "user",
      text: "Legal should review.",
      mentions: [{ name: "Legal", groupId: "g-legal" }],
    });
  });

  it.each([
    ["md-redline comment", '<!-- @comment{"id":"rc1","text":"review note","anchor":"Alpha"} -->'],
    ["legacy answer", '<!-- DRAFTMESH_ANSWER: {"id":"a1","questionId":"q1","selected":["yes"]} -->'],
    ["legacy question", '<!-- DRAFTMESH_QUESTION: {"id":"q1","prompt":"Ship?","options":["yes","no"]} -->'],
    ["legacy suggestion", '<!-- DRAFTMESH_SUGGESTION: {"id":"s1","op":"replace","replacement":"Beta"} -->'],
    ["plain comment", "<!-- human review note -->"],
  ])("canonicalizes an accepted %s in place while applying status and reply", (_name, envelope) => {
    const before = `Alpha.\n${envelope}\nOmega.\n`;
    const oldMarker = parseMarkers(before).annotations[0]!;
    const patched = patch(before, oldMarker.id, {
      baseVersionId: "v-base",
      status: "resolved",
      addReply: { text: "Recorded." },
    });

    expectOnlyEnvelopeChanged(before, patched, oldMarker.id);
    expect(patched).toContain("<!-- @draftmesh{");
    const updated = parseMarkers(patched).annotations[0]!;
    expect(updated.status).toBe("resolved");
    expect(updated.replies[0]).toMatchObject({ author: "Alice", text: "Recorded." });
  });
});
