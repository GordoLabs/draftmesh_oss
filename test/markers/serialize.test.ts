import { describe, it, expect } from "vitest";
import { serializeMarker } from "../../packages/contracts/src/markers/serialize.js";
import { parseMarkers } from "../../packages/contracts/src/markers/parse.js";
import type { Annotation } from "../../packages/contracts/src/markers/types.js";

// ---------------------------------------------------------------------------
// Scenario: Round-trip stability
// ---------------------------------------------------------------------------

describe("serializeMarker — round-trip", () => {
  it("annotation → serialize → parse → deep-equal (ignoring spliceByteOffset)", () => {
    const annotation: Annotation = {
      type: "comment",
      id: "c1",
      author: "Alice",
      principalKind: "user",
      timestamp: "2026-05-31T10:00:00Z",
      anchor: "tighten this section",
      status: "open",
      replies: [],
      payload: { text: "tighten this" },
      spliceByteOffset: 42,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsed = parseMarkers(result.marker);
    expect(parsed.annotations).toHaveLength(1);
    expect(parsed.degradedCount).toBe(0);

    const reparsed = parsed.annotations[0];
    expect(reparsed).toBeDefined();
    if (!reparsed) return;

    // Deep-equal ignoring spliceByteOffset (it becomes 0 in a bare marker)
    const { spliceByteOffset: _orig, ...originalFields } = annotation;
    const { spliceByteOffset: _reparsed, ...reparsedFields } = reparsed;
    expect(reparsedFields).toEqual(originalFields);
  });

  it("round-trip with replies", () => {
    const annotation: Annotation = {
      type: "question",
      id: "q1",
      author: "Robin",
      status: "open",
      replies: [
        {
          id: "r1",
          author: "planning-agent",
          principalKind: "agent",
          timestamp: "2026-05-31T10:05:00Z",
          text: "Q2 is infeasible until the three spikes clear.",
        },
      ],
      payload: { prompt: "Can we pull this to Q2?" },
      spliceByteOffset: 0,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsed = parseMarkers(result.marker);
    expect(parsed.annotations).toHaveLength(1);
    const reparsed = parsed.annotations[0];
    expect(reparsed).toBeDefined();
    if (!reparsed) return;

    const { spliceByteOffset: _o, ...orig } = annotation;
    const { spliceByteOffset: _r, ...repar } = reparsed;
    expect(repar).toEqual(orig);
  });

  it("round-trip for suggestion annotation", () => {
    const annotation: Annotation = {
      type: "suggestion",
      id: "s1",
      author: null,
      status: "open",
      replies: [],
      payload: { op: "replace", replacement: "better wording" },
      spliceByteOffset: 0,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsed = parseMarkers(result.marker);
    expect(parsed.annotations).toHaveLength(1);
    const reparsed = parsed.annotations[0];
    expect(reparsed).toBeDefined();
    if (!reparsed) return;

    const { spliceByteOffset: _o, ...orig } = annotation;
    const { spliceByteOffset: _r, ...repar } = reparsed;
    expect(repar).toEqual(orig);
  });
});

// ---------------------------------------------------------------------------
// Scenario: Payload containing '-->' is rejected
// ---------------------------------------------------------------------------

describe("serializeMarker — injection guard", () => {
  it("payload with '-->' in text returns ok:false", () => {
    const annotation: Annotation = {
      type: "comment",
      id: "inject1",
      author: null,
      status: "open",
      replies: [],
      payload: { text: "bad --> injection" },
      spliceByteOffset: 0,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("-->");
  });

  it("'-->' in reply text is also rejected", () => {
    const annotation: Annotation = {
      type: "comment",
      id: "inject2",
      author: null,
      status: "open",
      replies: [
        { author: "bot", text: "tricky --> end" },
      ],
      payload: { text: "safe" },
      spliceByteOffset: 0,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Scenario: Emitted marker structure
// ---------------------------------------------------------------------------

describe("serializeMarker — output structure", () => {
  it("contains exactly one '<!--' and one '-->'", () => {
    const annotation: Annotation = {
      type: "answer",
      id: "a1",
      author: null,
      status: "resolved",
      replies: [],
      payload: { questionId: "q1", selected: ["yes"] },
      spliceByteOffset: 0,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const marker = result.marker;
    // Count occurrences
    const openCount = [...marker.matchAll(/<!--/g)].length;
    const closeCount = [...marker.matchAll(/-->/g)].length;
    expect(openCount).toBe(1);
    expect(closeCount).toBe(1);

    expect(marker.startsWith("<!--")).toBe(true);
    expect(marker.endsWith("-->")).toBe(true);
  });

  it("always emits the @draftmesh token (never legacy or md-redline)", () => {
    const annotation: Annotation = {
      type: "comment",
      id: "c99",
      author: null,
      status: "open",
      replies: [],
      payload: { text: "canonical only" },
      spliceByteOffset: 0,
    };

    const result = serializeMarker(annotation);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.marker).toContain("@draftmesh{");
    expect(result.marker).not.toContain("@comment{");
    expect(result.marker).not.toContain("DRAFTMESH_");
  });
});

// ---------------------------------------------------------------------------
// Scenario: mentions/assignedTo serialization
// ---------------------------------------------------------------------------

describe("mentions/assignedTo serialization", () => {
  it("round-trips envelope + reply refs through serialize → parse", () => {
    const a: Annotation = {
      type: "question", id: "c-2", author: "A", status: "open",
      mentions: [{ name: "Maya", principalId: "01H" }],
      assignedTo: { name: "review-bot", principalKind: "agent" },
      replies: [{ author: "B", text: "ping", mentions: [{ name: "Dana" }] }],
      payload: { prompt: "which?" },
      spliceByteOffset: 0,
    };
    const ser = serializeMarker(a);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    const parsed = parseMarkers(ser.marker);
    expect(parsed.degradedCount).toBe(0);
    const m = parsed.annotations[0]!;
    expect(m.mentions).toEqual(a.mentions);
    expect(m.assignedTo).toEqual(a.assignedTo);
    expect(m.replies[0]!.mentions).toEqual([{ name: "Dana" }]);
  });

  it("omits absent/empty mentions and absent assignedTo from the envelope", () => {
    const a: Annotation = {
      type: "comment", id: "c-3", author: null, status: "open",
      replies: [], mentions: [], payload: { text: "x" }, spliceByteOffset: 0,
    };
    const ser = serializeMarker(a);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    expect(ser.marker).not.toContain("mentions");
    expect(ser.marker).not.toContain("assignedTo");
  });

  it("does not change the bytes of refs without groupId", () => {
    // Existing markers on disk must not be rewritten by the groupId addition.
    const a: Annotation = {
      type: "comment", id: "c-4", author: "A", status: "open",
      mentions: [{ name: "Maya", principalId: "01H", principalKind: "user" }],
      replies: [], payload: { text: "x" }, spliceByteOffset: 0,
    };
    const ser = serializeMarker(a);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    expect(ser.marker).toContain('"mentions":[{"name":"Maya","principalId":"01H","principalKind":"user"}]');
    expect(ser.marker).not.toContain("groupId");
  });

  it("round-trips a group mention (comment-mentions spec 2026-08-30)", () => {
    const a: Annotation = {
      type: "comment", id: "c-5", author: "A", status: "open",
      mentions: [{ name: "Legal", groupId: "01GRP" }],
      replies: [{ author: "B", text: "ping", mentions: [{ name: "Docs", groupId: "01GRP2" }] }],
      payload: { text: "x" }, spliceByteOffset: 0,
    };
    const ser = serializeMarker(a);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    const parsed = parseMarkers(ser.marker);
    expect(parsed.degradedCount).toBe(0);
    const m = parsed.annotations[0]!;
    expect(m.mentions).toEqual([{ name: "Legal", groupId: "01GRP" }]);
    expect(m.replies[0]!.mentions).toEqual([{ name: "Docs", groupId: "01GRP2" }]);
  });

  it("a serialized XOR-violating ref parses back to a surviving marker minus that ref", () => {
    // The serializer is type-driven, but the types cannot express the XOR —
    // an upstream bug that writes such a ref must degrade to a dropped ref on
    // the next read, never a dropped marker.
    const a: Annotation = {
      type: "comment", id: "c-6", author: "A", status: "open",
      mentions: [{ name: "Legal", groupId: "01GRP", principalId: "01H" }, { name: "Maya" }],
      replies: [], payload: { text: "x" }, spliceByteOffset: 0,
    };
    const ser = serializeMarker(a);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    const parsed = parseMarkers(ser.marker);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]!.mentions).toEqual([{ name: "Maya" }]);
  });
});
