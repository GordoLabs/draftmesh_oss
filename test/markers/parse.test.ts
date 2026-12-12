import { describe, it, expect } from "vitest";
import { parseMarkers, findMarkerRegions } from "../../packages/contracts/src/markers/parse.js";

// ---------------------------------------------------------------------------
// Scenario: Parse a canonical @draftmesh marker (happy path)
// ---------------------------------------------------------------------------

describe("parseMarkers — canonical comment marker", () => {
  it("returns one annotation with correct fields and spliceByteOffset", () => {
    const prefix = "# Title\n\nSome prose. ";
    const markerStr = `<!-- @draftmesh{"type":"comment","id":"c1","status":"open","payload":{"text":"tighten this"}} -->`;
    const suffix = " more prose.";
    const source = prefix + markerStr + suffix;

    const result = parseMarkers(source);

    expect(result.annotations).toHaveLength(1);
    expect(result.degradedCount).toBe(0);
    expect(result.duplicateIdCount).toBe(0);

    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;

    expect(ann.type).toBe("comment");
    expect(ann.id).toBe("c1");
    expect(ann.status).toBe("open");
    expect(ann.payload).toEqual({ text: "tighten this" });
    expect(ann.replies).toEqual([]);

    // spliceByteOffset must point at the '<' of '<!--' in source
    expect(ann.spliceByteOffset).toBe(source.indexOf("<!--"));
  });
});

// ---------------------------------------------------------------------------
// Scenario: Malformed marker → degrade, others survive
// ---------------------------------------------------------------------------

describe("parseMarkers — graceful degradation", () => {
  it("valid + truncated marker → one annotation, degradedCount 1, no throw", () => {
    const validMarker = `<!-- @draftmesh{"type":"comment","id":"v1","status":"open","payload":{"text":"valid"}} -->`;
    const corruptMarker = `<!-- @draftmesh{"type":"comment","id":"bad", -->`;
    const source = `prose ${validMarker} middle ${corruptMarker} end`;

    const result = parseMarkers(source);

    expect(result.annotations).toHaveLength(1);
    expect(result.degradedCount).toBe(1);

    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.id).toBe("v1");

    // Corrupt marker bytes still verbatim in source (we never mutate source)
    expect(source).toContain(corruptMarker);
  });

  it("canonical marker with unknown key degrades", () => {
    const source = `<!-- @draftmesh{"type":"comment","id":"x1","status":"open","payload":{"text":"ok"},"unknownKey":"oops"} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(0);
    expect(result.degradedCount).toBe(1);
  });

  it("canonical marker missing required type degrades", () => {
    const source = `<!-- @draftmesh{"id":"x2","status":"open","payload":{"text":"ok"}} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(0);
    expect(result.degradedCount).toBe(1);
  });

  it("canonical marker missing required id degrades", () => {
    const source = `<!-- @draftmesh{"type":"comment","status":"open","payload":{"text":"ok"}} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(0);
    expect(result.degradedCount).toBe(1);
  });

  it("canonical marker missing required payload degrades", () => {
    const source = `<!-- @draftmesh{"type":"comment","id":"x4","status":"open"} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(0);
    expect(result.degradedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Scenario: Back-compat — legacy and md-redline forms
// ---------------------------------------------------------------------------

describe("parseMarkers — back-compat", () => {
  it("@comment{…} maps to type:comment", () => {
    const source = `<!-- @comment{"id":"rc1","text":"review note","author":"Alice","anchor":"some prose"} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(1);
    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.type).toBe("comment");
    expect(ann.id).toBe("rc1");
    expect(ann.author).toBe("Alice");
    expect(ann.anchor).toBe("some prose");
    expect((ann.payload as { text: string }).text).toBe("review note");
    expect(result.degradedCount).toBe(0);
  });

  it("DRAFTMESH_ANSWER: maps to type:answer", () => {
    const source = `<!-- DRAFTMESH_ANSWER: {"questionId":"q1","selected":["yes"],"free":"extra"} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(1);
    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.type).toBe("answer");
    expect(ann.author).toBeNull();
    const p = ann.payload as { questionId: string; selected: string[] };
    expect(p.questionId).toBe("q1");
    expect(p.selected).toEqual(["yes"]);
    expect(result.degradedCount).toBe(0);
  });

  it("DRAFTMESH_QUESTION: maps to type:question", () => {
    const source = `<!-- DRAFTMESH_QUESTION: {"prompt":"Can we do this by Q2?","options":["yes","no"]} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(1);
    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.type).toBe("question");
    const p = ann.payload as { prompt: string; options: string[] };
    expect(p.prompt).toBe("Can we do this by Q2?");
    expect(p.options).toEqual(["yes", "no"]);
    expect(result.degradedCount).toBe(0);
  });

  it("DRAFTMESH_SUGGESTION: maps to type:suggestion", () => {
    const source = `<!-- DRAFTMESH_SUGGESTION: {"op":"replace","replacement":"new text"} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(1);
    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.type).toBe("suggestion");
    const p = ann.payload as { op: string; replacement: string };
    expect(p.op).toBe("replace");
    expect(p.replacement).toBe("new text");
    expect(result.degradedCount).toBe(0);
  });

  it("suggestion payload with string text is accepted and round-tripped", () => {
    const source = `<!-- @draftmesh{"type":"suggestion","id":"s1","status":"open","payload":{"op":"replace","replacement":"new text","text":"tightens the wording"}} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(1);
    expect(result.degradedCount).toBe(0);
    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.type).toBe("suggestion");
    const p = ann.payload as { op: string; replacement: string; text: string };
    expect(p.op).toBe("replace");
    expect(p.replacement).toBe("new text");
    expect(p.text).toBe("tightens the wording");
  });

  it("suggestion payload with non-string text degrades", () => {
    const source = `<!-- @draftmesh{"type":"suggestion","id":"s2","status":"open","payload":{"op":"replace","replacement":"new text","text":42}} -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(0);
    expect(result.degradedCount).toBe(1);
  });

  it("plain <!-- a human note --> maps to type:comment with author:null", () => {
    const source = `<!-- a human note -->`;
    const result = parseMarkers(source);
    expect(result.annotations).toHaveLength(1);
    const ann = result.annotations[0];
    expect(ann).toBeDefined();
    if (!ann) return;
    expect(ann.type).toBe("comment");
    expect(ann.author).toBeNull();
    expect((ann.payload as { text: string }).text).toBe("a human note");
    expect(result.degradedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Scenario: Empty document
// ---------------------------------------------------------------------------

describe("parseMarkers — empty document", () => {
  it("no markers → empty annotation list, no errors", () => {
    const source = "# Just prose\n\nNo markers here.";
    const result = parseMarkers(source);
    expect(result.annotations).toEqual([]);
    expect(result.degradedCount).toBe(0);
    expect(result.duplicateIdCount).toBe(0);
  });

  it("empty string → empty result", () => {
    const result = parseMarkers("");
    expect(result.annotations).toEqual([]);
    expect(result.degradedCount).toBe(0);
    expect(result.duplicateIdCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Scenario: Duplicate ids
// ---------------------------------------------------------------------------

describe("parseMarkers — duplicate ids", () => {
  it("two markers sharing an id → both returned, duplicateIdCount === 1", () => {
    const m1 = `<!-- @draftmesh{"type":"comment","id":"dup","status":"open","payload":{"text":"first"}} -->`;
    const m2 = `<!-- @draftmesh{"type":"comment","id":"dup","status":"open","payload":{"text":"second"}} -->`;
    const source = `${m1} prose ${m2}`;

    const result = parseMarkers(source);

    expect(result.annotations).toHaveLength(2);
    expect(result.duplicateIdCount).toBe(1);
    expect(result.annotations[0]?.id).toBe("dup");
    expect(result.annotations[1]?.id).toBe("dup");
  });
});

// ---------------------------------------------------------------------------
// Scenario: mentions/assignedTo (threaded-replies spec 2026-07-04)
// ---------------------------------------------------------------------------

describe("mentions/assignedTo (threaded-replies spec 2026-07-04)", () => {
  const base = {
    type: "comment", id: "c-1", author: "A", status: "open",
    payload: { text: "hi" },
  };

  it("parses envelope mentions and assignedTo", () => {
    const src = `<!-- @draftmesh${JSON.stringify({
      ...base,
      mentions: [{ name: "Maya", principalId: "01H", principalKind: "user" }],
      assignedTo: { name: "review-bot", principalKind: "agent" },
    })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    const m = parsed.annotations[0]!;
    expect(m.mentions).toEqual([{ name: "Maya", principalId: "01H", principalKind: "user" }]);
    expect(m.assignedTo).toEqual({ name: "review-bot", principalKind: "agent" });
  });

  it("parses reply mentions", () => {
    const src = `<!-- @draftmesh${JSON.stringify({
      ...base,
      replies: [{ author: "B", text: "ping", mentions: [{ name: "Dana" }] }],
    })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]!.replies[0]!.mentions).toEqual([{ name: "Dana" }]);
  });

  it("drops malformed refs individually — marker survives", () => {
    const src = `<!-- @draftmesh${JSON.stringify({
      ...base,
      mentions: [
        { name: "Maya" },
        { name: "" },                       // empty name → dropped
        { name: "X", bogus: 1 },            // unknown key → dropped
        { principalId: "01H" },             // missing name → dropped
        "not-an-object",                    // → dropped
        { name: "Y", principalKind: "nope" }, // bad kind → dropped
      ],
      assignedTo: { name: "" },             // invalid → dropped entirely
    })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    const m = parsed.annotations[0]!;
    expect(m.mentions).toEqual([{ name: "Maya" }]);
    expect(m.assignedTo).toBeUndefined();
  });

  it("non-array mentions is treated as absent — marker survives", () => {
    const src = `<!-- @draftmesh${JSON.stringify({ ...base, mentions: "Maya" })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]!.mentions).toBeUndefined();
  });

  it("empty mentions array normalizes to absent", () => {
    const src = `<!-- @draftmesh${JSON.stringify({ ...base, mentions: [] })} -->`;
    expect(parseMarkers(src).annotations[0]!.mentions).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Scenario: group mentions (comment-mentions spec 2026-08-30)
// ---------------------------------------------------------------------------

describe("group mentions (comment-mentions spec 2026-08-30)", () => {
  const base = {
    type: "comment", id: "g-1", author: "A", status: "open",
    payload: { text: "hi" },
  };

  it("parses group refs in envelope and reply mentions", () => {
    const src = `<!-- @draftmesh${JSON.stringify({
      ...base,
      mentions: [{ name: "Legal", groupId: "01GRP" }, { name: "Maya", principalId: "01H" }],
      replies: [{ author: "B", text: "ping", mentions: [{ name: "Docs", groupId: "01GRP2" }] }],
    })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    const m = parsed.annotations[0]!;
    expect(m.mentions).toEqual([{ name: "Legal", groupId: "01GRP" }, { name: "Maya", principalId: "01H" }]);
    expect(m.replies[0]!.mentions).toEqual([{ name: "Docs", groupId: "01GRP2" }]);
  });

  it("drops XOR-violating and malformed group refs individually — marker survives", () => {
    const src = `<!-- @draftmesh${JSON.stringify({
      ...base,
      mentions: [
        { name: "Legal", groupId: "01GRP", principalId: "01H" },      // XOR: with principalId → dropped
        { name: "Legal", groupId: "01GRP", principalKind: "user" },   // XOR: with principalKind → dropped
        { name: "Legal", groupId: "" },                               // empty groupId → dropped
        { name: "Legal", groupId: 7 },                                // non-string groupId → dropped
        { name: "Legal", groupId: "01GRP" },                          // valid → kept
      ],
    })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]!.mentions).toEqual([{ name: "Legal", groupId: "01GRP" }]);
  });

  it("drops a group ref in assignedTo — marker survives unassigned", () => {
    const src = `<!-- @draftmesh${JSON.stringify({
      ...base,
      assignedTo: { name: "Legal", groupId: "01GRP" },
    })} -->`;
    const parsed = parseMarkers(src);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]!.assignedTo).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// findMarkerRegions — DraftMesh-shaped spans only (narrower than
// findCommentRegions, which returns every `<!-- … -->` region). Workspace
// search masks these out so marker payloads are not searched as prose.
// ---------------------------------------------------------------------------

describe("findMarkerRegions", () => {
  it("locates a canonical marker with the same [start,end) the parse scan uses", () => {
    const m = `<!-- @draftmesh${JSON.stringify({
      type: "comment",
      id: "m1",
      author: null,
      status: "open",
      payload: { text: "hi" },
    })} -->`;
    const src = `prose ${m} more`;
    expect(findMarkerRegions(src)).toEqual([
      { start: src.indexOf("<!--"), end: src.indexOf("<!--") + m.length },
    ]);
  });

  it("ignores an ordinary human html comment", () => {
    expect(findMarkerRegions("a <!-- note to self --> b")).toEqual([]);
  });

  it("locates every legacy / md-redline token form", () => {
    for (const inner of [
      '@comment{"text":"x"}',
      'DRAFTMESH_ANSWER: {"text":"x"}',
      'DRAFTMESH_QUESTION: {"text":"x"}',
      'DRAFTMESH_SUGGESTION: {"text":"x"}',
    ]) {
      expect(findMarkerRegions(`a <!-- ${inner} --> b`)).toHaveLength(1);
    }
  });

  it("locates a MALFORMED marker, which parseMarkers drops as degraded", () => {
    const src = "a <!-- @draftmesh{not json --> b";
    expect(parseMarkers(src).annotations).toEqual([]);
    expect(findMarkerRegions(src)).toHaveLength(1);
  });

  it("stops at an unclosed comment, exactly as the parse scan does", () => {
    const closed = '<!-- @draftmesh{"type":"comment"} -->';
    const src = `${closed} <!-- @draftmesh{ unterminated`;
    expect(findMarkerRegions(src)).toEqual([{ start: 0, end: closed.length }]);
  });

  it("returns no regions for marker-free prose", () => {
    expect(findMarkerRegions("just plain text")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #741 D13: the host-owned context stamp on a comment or question
// ---------------------------------------------------------------------------

describe("parseMarkers — comment context stamp (#741 D13)", () => {
  const HASH = `sha256:${"a".repeat(64)}`;

  it("comment payload keeps versionId and blockHash", () => {
    const src = `<!-- @draftmesh{"type":"comment","id":"c1","status":"open","payload":{"text":"t","versionId":"v1","blockHash":"${HASH}"}} -->`;
    const [ann] = parseMarkers(src).annotations;
    expect(ann?.payload).toEqual({ text: "t", versionId: "v1", blockHash: HASH });
  });

  it("question payload keeps them too", () => {
    const src = `<!-- @draftmesh{"type":"question","id":"q1","status":"open","payload":{"prompt":"p?","versionId":"v1","blockHash":"${HASH}"}} -->`;
    const [ann] = parseMarkers(src).annotations;
    expect(ann?.payload).toEqual({ prompt: "p?", versionId: "v1", blockHash: HASH });
  });

  it("a malformed blockHash is dropped and the marker still parses", () => {
    for (const bad of [`"md5:abc"`, `42`, `"sha256:XYZ"`, `""`]) {
      const src = `<!-- @draftmesh{"type":"comment","id":"c1","status":"open","payload":{"text":"t","versionId":7,"blockHash":${bad}}} -->`;
      const parsed = parseMarkers(src);
      expect(parsed.degradedCount).toBe(0);
      expect(parsed.annotations[0]?.payload).toEqual({ text: "t" });
    }
  });
});
