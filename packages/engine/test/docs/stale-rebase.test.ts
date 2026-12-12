/**
 * #587 Phase 1 — the pure planners behind the MCP door's one-shot stale-base
 * rebase (D2 for quote-anchored adds, D3 for patch-by-id).
 */
import { describe, it, expect } from "vitest";
import type { PrincipalRef } from "@draftmesh/contracts";
import { computeAddMarker, computePatchMarker } from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";
import {
  exactQuoteOccurrences,
  planAddMarkerRebase,
  patchKeepsOutsideBytes,
  planPatchMarkerRebase,
  rebasedPatchIsEnvelopeOnly,
} from "../../src/docs/stale-rebase.js";

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};
const BOB_REF: PrincipalRef = { principalId: "01BOB", name: "Bob" };

function add(content: string, over: Partial<AddMarkerBody>): { content: string; id: string } {
  const body = {
    type: "comment",
    baseVersionId: "v-base",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: { text: "a note" },
    ...over,
  } as AddMarkerBody;
  const r = computeAddMarker(content, body, ALICE, "doc.md");
  if (!r.ok) throw new Error(`add failed: ${r.code}`);
  return { content: r.newContent, id: r.marker.id };
}

function comment(content: string, quote: string, spliceByteOffset = 0) {
  return add(content, { anchor: { quote, spliceByteOffset } });
}

function reply(content: string, id: string): string {
  const r = computePatchMarker(
    content,
    id,
    { baseVersionId: "v-base", addReply: { text: "agreed" } },
    ALICE,
    "doc.md",
  );
  if (!r.ok || r.kind !== "write") throw new Error("reply failed");
  return r.newContent;
}

describe("exactQuoteOccurrences", () => {
  it("counts a quote that also appears inside a marker envelope once", () => {
    const { content } = comment("Alpha beta gamma.\n", "beta");
    // The envelope carries the quote as its anchor — that copy must not count.
    expect(content.indexOf("beta", content.indexOf("<!--"))).toBeGreaterThan(-1);
    expect(exactQuoteOccurrences(content, "beta")).toEqual([6]);
  });

  it("counts overlapping occurrences", () => {
    expect(exactQuoteOccurrences("aaaa", "aa")).toEqual([0, 1, 2]);
    expect(exactQuoteOccurrences("aaaa", "")).toEqual([]);
  });

  it("a surrogate pair before the quote keeps the JS-string index", () => {
    const content = "😀 quote here";
    expect(exactQuoteOccurrences(content, "quote")).toEqual([3]);
    const plan = planAddMarkerRebase("quote here", content, "quote");
    expect(plan).toEqual({ ok: true, spliceByteOffset: 3 });
  });
});

describe("planAddMarkerRebase", () => {
  it("plans a rebase at the current index when the quote is unique at base and now", () => {
    const base = "Intro.\n\nThe target sentence.\n";
    const current = "A new first paragraph someone added.\n\nIntro.\n\nThe target sentence.\n";
    const plan = planAddMarkerRebase(base, current, "target sentence");
    expect(plan).toEqual({ ok: true, spliceByteOffset: current.indexOf("target sentence") });
    if (!plan.ok) return;
    // The planned index works as computeAddMarker's withinOffset: the marker
    // binds to that occurrence.
    const r = computeAddMarker(
      current,
      {
        type: "comment",
        baseVersionId: "v",
        anchor: { quote: "target sentence", spliceByteOffset: plan.spliceByteOffset },
        payload: { text: "x" },
      } as AddMarkerBody,
      ALICE,
      "doc.md",
    );
    expect(r.ok).toBe(true);
  });

  it("refuses a quote duplicated at the base and unique now, reporting the larger count", () => {
    expect(planAddMarkerRebase("dup and dup and dup", "dup only", "dup")).toEqual({ ok: false, occurrences: 3 });
  });

  it("refuses a quote unique at the base and duplicated now", () => {
    expect(planAddMarkerRebase("one quote", "one quote, two quote", "quote")).toEqual({
      ok: false,
      occurrences: 2,
    });
    expect(planAddMarkerRebase("x", "y", "")).toEqual({ ok: false, occurrences: 0 });
    expect(planAddMarkerRebase("one quote", "gone", "quote")).toEqual({ ok: false, occurrences: 1 });
  });
});

describe("planPatchMarkerRebase", () => {
  it("patch: unchanged envelope with an edit elsewhere is ok", () => {
    const { content: base, id } = comment("# Title\n\nFirst para.\n\nSecond para.\n", "First para");
    const current = base.replace("Second para.", "Second para, edited by someone else.");
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: true });
  });

  it("patch: a duplicate of a comment's quote added after it stays envelope-only", () => {
    const { content: base, id } = comment("Ship it.\n\nOther text.\n", "Ship it");
    const current = `${base}\nShip it.\n`;
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: true });
    expect(patchKeepsOutsideBytes(current, reply(current, id), id)).toBe(true);
  });

  it("patch: an edited quote is orphaned", () => {
    const { content: base, id } = comment("The quick brown fox.\n", "quick brown");
    const current = base.replace("quick brown", "slow grey");
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: false, reason: "orphaned" });
  });

  it("patch: a changed envelope (new reply) is envelope_changed", () => {
    const { content: base, id } = comment("Some prose here.\n", "prose");
    const current = reply(base, id);
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: false, reason: "envelope_changed" });
  });

  it("patch: approval_request target is sign_off", () => {
    const { content: base, id } = add("Plan body.\n", {
      type: "approval_request",
      payload: {},
      assignedTo: BOB_REF,
    } as Partial<AddMarkerBody>);
    const current = base.replace("Plan body.", "Plan body, revised.");
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: false, reason: "sign_off" });
  });

  it("patch: doc-level empty-anchor comment with unchanged envelope is ok", () => {
    const { content: base, id } = comment("Para one.\n\nPara two.\n", "");
    const current = base.replace("Para two.", "Para two, plus more.");
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: true });
    expect(planPatchMarkerRebase(base, "Para one.\n", id)).toEqual({ ok: false, reason: "missing" });
  });

  // #587 R1-1 exposed #835: a remove/re-anchor PATCH moved this marker from B
  // to the last quote occurrence. PATCH is now envelope-only, so the changing
  // occurrence ordinal has no power to move it.
  const SECTIONS = (names: string[]) => names.map((n) => `## ${n}\n\nSame line.\n`).join("\n");

  function r1Repro(): { base: string; current: string; id: string } {
    const plain = SECTIONS(["A", "B", "Z"]);
    const { content: base, id } = comment(plain, "Same line.", plain.indexOf("## B") + 7);
    // The marker trails Section B's occurrence.
    expect(base.indexOf("<!--")).toBeGreaterThan(base.indexOf("## B"));
    expect(base.indexOf("<!--")).toBeLessThan(base.indexOf("## Z"));
    const markerAt = base.indexOf("<!--");
    const head = base.slice(0, markerAt);
    const tail = base.slice(markerAt);
    const current = `${head.slice(head.indexOf("## B"))}${tail}\n## C\n\nSame line.\n`;
    return { base, current, id };
  }

  it("R1-1: the same quote ordinal in a different passage remains safe in place", () => {
    const { base, current, id } = r1Repro();
    expect(exactQuoteOccurrences(base, "Same line.")).toHaveLength(3);
    expect(exactQuoteOccurrences(current, "Same line.")).toHaveLength(3);
    const baseStart = base.indexOf("<!--");
    const atBase = reply(base, id);
    expect(atBase.indexOf("<!--")).toBe(baseStart);
    expect(atBase.indexOf("<!--")).toBeLessThan(atBase.indexOf("## Z"));
    const currentStart = current.indexOf("<!--");
    const atNow = reply(current, id);
    expect(atNow.indexOf("<!--")).toBe(currentStart);
    expect(atNow.indexOf("<!--")).toBeLessThan(atNow.indexOf("## Z"));
    expect(patchKeepsOutsideBytes(current, atNow, id)).toBe(true);
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: true });
  });

  it("patch: a duplicate of the quote added BEFORE the marker's passage still rebases (it does not re-anchor)", () => {
    const { content: base, id } = comment("Intro.\n\nShip it.\n\nOther text.\n", "Ship it");
    const current = `Ship it early, says a new first paragraph.\n\n${base}`;
    expect(exactQuoteOccurrences(current, "Ship it")).toHaveLength(2);
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: true });
    // And the real patch over `current` changes only the marker's own bytes.
    const patched = reply(current, id);
    expect(patchKeepsOutsideBytes(current, patched, id)).toBe(true);
  });

  it("patch: a suggestion keeps its passage when a duplicate is added after it", () => {
    const { content: base, id } = add("One.\n\nShip it.\n\nTwo.\n", {
      type: "suggestion",
      anchor: { quote: "Ship it", spliceByteOffset: 5 },
      payload: { op: "replace", replacement: "Ship it now" },
    } as Partial<AddMarkerBody>);
    const current = base.replace("Two.", "Two, edited.") + "\nShip it.\n";
    expect(planPatchMarkerRebase(base, current, id)).toEqual({ ok: true });
  });
});

describe("rebased patch post-check (#587 R1-1)", () => {
  function r1(): { current: string; id: string } {
    const plain = ["A", "B", "Z"].map((n) => `## ${n}\n\nSame line.\n`).join("\n");
    const { content: base, id } = comment(plain, "Same line.", plain.indexOf("## B") + 7);
    const markerAt = base.indexOf("<!--");
    const head = base.slice(0, markerAt);
    const current = `${head.slice(head.indexOf("## B"))}${base.slice(markerAt)}\n## C\n\nSame line.\n`;
    return { current, id };
  }

  it("accepts R1-1 now that the real patch stays envelope-only", () => {
    const { current, id } = r1();
    const before = current.indexOf("<!--");
    const patched = reply(current, id);
    expect(patched.indexOf("<!--")).toBe(before);
    expect(patched.indexOf("<!--")).toBeLessThan(patched.indexOf("## C"));
    expect(patchKeepsOutsideBytes(current, patched, id)).toBe(true);
    expect(
      rebasedPatchIsEnvelopeOnly(current, id, { baseVersionId: "v", addReply: { text: "agreed" } }, "doc.md"),
    ).toBe(true);
  });

  it("accepts an envelope-only rewrite and refuses any byte touched outside the span", () => {
    const { content, id } = comment("Para one.\n\nPara two.\n", "Para one");
    const patched = reply(content, id);
    expect(patchKeepsOutsideBytes(content, patched, id)).toBe(true);
    expect(rebasedPatchIsEnvelopeOnly(content, id, { baseVersionId: "v", status: "resolved" }, "doc.md")).toBe(true);
    // A byte changed after the marker, a byte changed before it, a padding newline gained.
    expect(patchKeepsOutsideBytes(content, patched.replace("Para two.", "Para 2."), id)).toBe(false);
    expect(patchKeepsOutsideBytes(content, patched.replace("Para one.", "Para 1."), id)).toBe(false);
    const at = patched.indexOf("<!--");
    expect(patchKeepsOutsideBytes(content, `${patched.slice(0, at)}\n${patched.slice(at)}`, id)).toBe(false);
    expect(patchKeepsOutsideBytes(content, "no marker here", id)).toBe(false);
  });

  it("an orphaning patch is not envelope-only", () => {
    const { content, id } = comment("The quick brown fox.\n", "quick brown");
    const edited = content.replace("quick brown", "slow grey");
    expect(rebasedPatchIsEnvelopeOnly(edited, id, { baseVersionId: "v", addReply: { text: "x" } }, "doc.md")).toBe(
      false,
    );
  });
});
