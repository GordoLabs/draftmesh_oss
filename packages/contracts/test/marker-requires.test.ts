import { describe, expect, it } from "vitest";
import {
  MARKER_REQUIREMENTS,
  REQUIREMENT_MARKER_TYPES,
  isMarkerRequirement,
  markerTypeTakesRequirement,
  normalizeRequirement,
  parseMarkers,
  requirementRank,
  serializeMarker,
  tryParseMarkerEnvelope,
  type Annotation,
} from "../src/markers/index.js";

function parseOne(source: string): Annotation {
  const parsed = parseMarkers(source);
  expect(parsed.degradedCount).toBe(0);
  expect(parsed.annotations).toHaveLength(1);
  return parsed.annotations[0] as Annotation;
}

function reserialize(a: Annotation): string {
  const r = serializeMarker(a);
  if (!r.ok) throw new Error(r.error);
  return r.marker;
}

const ASSIGNEE = { name: "Dana", principalId: "u_dana", principalKind: "user" as const };

// Canonical pre-Phase-4 markers (the serializer's own field order), one per
// shape a requirement could ride on, plus a comment with replies and mentions.
const LEGACY_FIXTURES = [
  '<!-- @draftmesh{"type":"approval_request","id":"r1","author":"Ann","principalId":"u_ann","principalKind":"user","timestamp":"2026-11-01T10:00:00.000Z","status":"open","assignedTo":{"name":"Dana","principalId":"u_dana","principalKind":"user"},"payload":{"contentHash":"sha256:abc","versionId":"v1","note":"please","dueDate":"2026-12-24"}} -->',
  '<!-- @draftmesh{"type":"question","id":"q1","author":"Ann","anchor":"the plan","status":"open","replies":[{"id":"rp1","author":"Bo","principalKind":"agent","timestamp":"2026-11-01T10:01:00.000Z","text":"maybe","mentions":[{"name":"Ann","principalId":"u_ann"}]}],"mentions":[{"name":"Team","groupId":"g1"}],"payload":{"prompt":"Ship it?","options":["yes","no"]}} -->',
  '<!-- @draftmesh{"type":"comment","id":"c1","author":null,"status":"resolved","payload":{"text":"looks good"}} -->',
];

describe("marker requires: parse and serialize", () => {
  it.each(["question", "approval_request"] as const)("a %s with requires: human round-trips, after assignedTo and before payload", (type) => {
    const payload = type === "question" ? { prompt: "Ship it?" } : { contentHash: "sha256:abc" };
    const source = `<!-- @draftmesh${JSON.stringify({ type, id: "m1", author: "Ann", status: "open", assignedTo: ASSIGNEE, requires: "human", payload })} -->`;
    const a = parseOne(source);
    expect(a.requires).toBe("human");
    const out = reserialize(a);
    expect(out).toBe(source);
    expect(out.indexOf('"assignedTo"')).toBeLessThan(out.indexOf('"requires"'));
    expect(out.indexOf('"requires"')).toBeLessThan(out.indexOf('"payload"'));
  });

  it("requires: addressee round-trips", () => {
    const source = `<!-- @draftmesh${JSON.stringify({ type: "approval_request", id: "r2", author: "Ann", status: "open", assignedTo: ASSIGNEE, requires: "addressee", payload: {} })} -->`;
    const a = parseOne(source);
    expect(a.requires).toBe("addressee");
    expect(reserialize(a)).toBe(source);
  });

  it("serializes requires only when present, and puts it before payload even without an assignee", () => {
    const a = parseOne('<!-- @draftmesh{"type":"question","id":"q9","author":null,"status":"open","requires":"human","payload":{"prompt":"?"}} -->');
    const out = reserialize(a);
    expect(out).toBe('<!-- @draftmesh{"type":"question","id":"q9","author":null,"status":"open","requires":"human","payload":{"prompt":"?"}} -->');
    delete a.requires;
    expect(reserialize(a)).not.toContain("requires");
  });

  it("accepts and drops requires on a comment (and every other type), so the marker still parses", () => {
    const source = '<!-- @draftmesh{"type":"comment","id":"c2","author":"Ann","status":"open","requires":"human","payload":{"text":"hi"}} -->';
    const a = parseOne(source);
    expect(a.type).toBe("comment");
    expect(a).not.toHaveProperty("requires");
    expect(reserialize(a)).toBe('<!-- @draftmesh{"type":"comment","id":"c2","author":"Ann","status":"open","payload":{"text":"hi"}} -->');
    for (const raw of [
      { type: "answer", id: "a1", requires: "addressee", payload: { questionId: "q1" } },
      { type: "suggestion", id: "s1", requires: "human", payload: { op: "insert", replacement: "x" } },
      { type: "approval", id: "ap1", requires: "human", payload: { decision: "approved", contentHash: "h" } },
    ]) {
      const r = tryParseMarkerEnvelope(raw);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value).not.toHaveProperty("requires");
    }
  });

  it.each([["Human"], [3], [{ who: "human" }], [""], [true], [["human"]]])("fails closed: requires %j reads as human", (raw) => {
    const r = tryParseMarkerEnvelope({ type: "question", id: "q1", requires: raw, payload: { prompt: "?" } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.requires).toBe("human");
      expect(r.value.payloadInvalid).toBeUndefined();
    }
  });

  it("requires: null reads as no requirement", () => {
    const r = tryParseMarkerEnvelope({ type: "approval_request", id: "r1", requires: null, payload: {} });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).not.toHaveProperty("requires");
  });

  it("a garbled requires inside a document never degrades the marker", () => {
    const parsed = parseMarkers('Prose <!-- @draftmesh{"type":"question","id":"q1","requires":"HUMAN!!","payload":{"prompt":"?"}} --> more');
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]?.requires).toBe("human");
  });

  it.each(LEGACY_FIXTURES.map((f) => [f]))("a legacy marker is byte-identical through parse and serialize: %s", (fixture) => {
    const a = parseOne(`# Doc\n\nSome text ${fixture}\n`);
    expect(a).not.toHaveProperty("requires");
    expect(a).not.toHaveProperty("onBehalfOf");
    expect(reserialize(a)).toBe(fixture);
  });
});

describe("requirement helpers", () => {
  it("lists the requirements and the types that take one", () => {
    expect(MARKER_REQUIREMENTS).toEqual(["human", "addressee"]);
    expect(REQUIREMENT_MARKER_TYPES).toEqual(["question", "approval_request"]);
  });

  it.each([
    ["question", true],
    ["approval_request", true],
    ["comment", false],
    ["answer", false],
    ["suggestion", false],
    ["approval", false],
  ] as const)("markerTypeTakesRequirement(%s) is %s", (type, expected) => {
    expect(markerTypeTakesRequirement(type)).toBe(expected);
  });

  it.each([
    [undefined, 0],
    [null, 0],
    ["human", 1],
    ["addressee", 2],
  ] as const)("requirementRank(%j) is %d", (r, rank) => {
    expect(requirementRank(r)).toBe(rank);
  });

  it.each([
    [undefined, undefined],
    [null, undefined],
    ["human", "human"],
    ["addressee", "addressee"],
    ["Human", "human"],
    ["ADDRESSEE", "human"],
    [3, "human"],
    [0, "human"],
    ["", "human"],
    [false, "human"],
    [{}, "human"],
  ] as const)("normalizeRequirement(%j) is %j", (raw, expected) => {
    expect(normalizeRequirement(raw)).toBe(expected);
  });

  it.each([
    ["human", true],
    ["addressee", true],
    ["Human", false],
    [null, false],
    [undefined, false],
    [1, false],
  ] as const)("isMarkerRequirement(%j) is %s", (v, expected) => {
    expect(isMarkerRequirement(v)).toBe(expected);
  });
});
