/**
 * Issue #465 — a block comment on a LIST ITEM split the rendered list in two.
 *
 * #284 own-lines a marker between blocks, and inside a list "the next line" is
 * the next item: `- R3\n<!-- @draftmesh… -->\n- R4` is `list, html, list` to a
 * CommonMark reader (an HTML block start is never a lazy continuation), so the
 * read surface drew a gap between R3 and R4 and the gutter badge — positioned
 * at the marker — sat beside R4. The fix walks the marker to the end of the
 * WHOLE list, the way #284 walks it to the end of a hard-wrapped paragraph.
 *
 * The structural assertions use the parser the engine's own strip runs
 * (`mdast-util-from-markdown` + gfm), never a line-shape approximation.
 *
 * The request shape is the read surface's real one: `anchorFromBlockRange`
 * quotes the hovered `li`'s own source slice (list prefix included, trailing
 * whitespace trimmed) and sends its START as `spliceByteOffset`.
 *
 * #738 made the in-item writer the default, so this walk is now the legacy
 * placement behind the `DRAFTMESH_IN_ITEM_MARKERS=0` rollback. The file pins
 * that rollback to keep it honest; the default is marker-ops-in-item.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { List, Root } from "mdast";
import { findCommentRegions, parseMarkers, resolveAnchor } from "@draftmesh/contracts";

import { computeAddMarker, computeDecideSuggestion, removeMarkerSpan } from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody } from "../../src/docs/doc-store.js";

beforeEach(() => vi.stubEnv("DRAFTMESH_IN_ITEM_MARKERS", "0"));
afterEach(() => vi.unstubAllEnvs());

const DANA: AuthorStamp = {
  marker: { author: "Dana", principalId: "01DANA", principalKind: "user" },
  commitAuthor: { name: "Dana", email: "dana@e.local" },
  usedFallback: false,
};

/** The PRD shape from the focus-group repro: requirements as a tight list. */
const PRD = [
  "# Requirements",
  "",
  "- **R1.** Sign-in works offline.",
  "- **R2.** A reviewer can comment on any block.",
  "- **R3.** Invitations expire after seven days.",
  "- **R4.** Admins can export the audit log.",
  "",
  "Out of scope: billing.",
  "",
].join("\n");

function parse(content: string): Root {
  return fromMarkdown(content, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

function lists(content: string): List[] {
  return parse(content).children.filter((n): n is List => n.type === "list");
}

/** Comment on the list item whose source line starts with `itemLine`, as the 💬 affordance does. */
function commentOnItem(content: string, itemLine: string) {
  const from = content.indexOf(itemLine);
  if (from === -1) throw new Error(`item not in content: ${itemLine}`);
  const body = {
    type: "comment",
    baseVersionId: "v-base",
    anchor: { quote: itemLine, spliceByteOffset: from },
    payload: { text: "Seven days is too short for enterprise invites." },
  } as AddMarkerBody;
  const res = computeAddMarker(content, body, DANA, "product/prd.md");
  if (!res.ok) throw new Error(`computeAddMarker failed: ${JSON.stringify(res)}`);
  return res;
}

const R3 = "- **R3.** Invitations expire after seven days.";

describe("issue #465: a block comment on a list item keeps the list one tight list", () => {
  it("the issue's repro — R3 of four: ONE list, still tight, all four items, the marker after it", () => {
    // Before the fix: [heading, list(3), html, list(1), paragraph].
    const res = commentOnItem(PRD, R3);
    const found = lists(res.newContent);
    expect(found).toHaveLength(1);
    expect(found[0]?.spread).toBe(false);
    expect(found[0]?.children).toHaveLength(4);
    expect(parse(res.newContent).children.map((n) => n.type)).toEqual(["heading", "list", "html", "paragraph"]);
    // Every item is still exactly its own text — nothing was glued into R3 or R4.
    const r4 = "- **R4.** Admins can export the audit log.";
    expect(res.newContent).toContain(`${R3}\n${r4}\n<!-- @draftmesh`);
    expect(res.orphaned).toBe(false);
  });

  it("holds for every item that is not the last, and for an ordered list", () => {
    for (const item of ["- **R1.** Sign-in works offline.", "- **R2.** A reviewer can comment on any block.", R3]) {
      const found = lists(commentOnItem(PRD, item).newContent);
      expect(found, item).toHaveLength(1);
      expect(found[0]?.spread, item).toBe(false);
    }
    const ordered = "1. first\n2. second\n3. third\n\nAfter.\n";
    const found = lists(commentOnItem(ordered, "2. second").newContent);
    expect(found).toHaveLength(1);
    expect(found[0]?.ordered).toBe(true);
    expect(found[0]?.children).toHaveLength(3);
  });

  it("a nested item's comment does not cut its parent list, and a loose list stays one list", () => {
    const nested = "- parent\n  - child a\n  - child b\n- sibling\n";
    const n = lists(commentOnItem(nested, "- child a").newContent);
    expect(n).toHaveLength(1);
    expect(n[0]?.children).toHaveLength(2);
    expect(n[0]?.spread).toBe(false);

    const loose = "- one\n\n- two\n\n- three\n\nAfter.\n";
    const l = lists(commentOnItem(loose, "- two").newContent);
    expect(l).toHaveLength(1);
    expect(l[0]?.children).toHaveLength(3);
  });

  it("the marker still binds to ITS item: the daemon's nearOffset rule resolves the quote to R3", () => {
    const res = commentOnItem(PRD, R3);
    const resolved = resolveAnchor(res.newContent, R3, findCommentRegions(res.newContent), {
      minSurvivingFraction: 1,
      nearOffset: res.marker.spliceByteOffset,
    });
    expect(resolved.orphaned).toBe(false);
    expect(resolved.offset).toBe(res.newContent.indexOf(R3) + R3.length);
  });

  it("commenting moves neither contentHash nor, on removal, a single byte", () => {
    const res = commentOnItem(PRD, R3);
    expect(contentHash(res.newContent)).toBe(contentHash(PRD));
    expect(removeMarkerSpan(res.newContent, res.marker.spliceByteOffset)).toBe(PRD);
  });

  it("a second comment on another item also lands after the list, and the list stays whole", () => {
    const first = commentOnItem(PRD, R3);
    const second = commentOnItem(first.newContent, "- **R1.** Sign-in works offline.");
    const found = lists(second.newContent);
    expect(found).toHaveLength(1);
    expect(found[0]?.children).toHaveLength(4);
    expect(contentHash(second.newContent)).toBe(contentHash(PRD));
  });

  it("STATED TRADE-OFF: a quote that repeats later in the same list keeps the between-items placement", () => {
    // Walking past the second "- same" would re-bind the marker to it (the
    // #86 defect) — the #284 quote guard refuses the walk, as it does for a
    // quote repeated within one paragraph.
    const doc = "- same\n- other\n- same\n";
    const res = commentOnItem(doc, "- same");
    expect(res.newContent.startsWith("- same\n<!-- @draftmesh")).toBe(true);
    const resolved = resolveAnchor(res.newContent, "- same", findCommentRegions(res.newContent), {
      minSurvivingFraction: 1,
      nearOffset: res.marker.spliceByteOffset,
    });
    expect(resolved.offset).toBe("- same".length);
  });

  it("the LAST item, and a list inside a blockquote, keep their placement", () => {
    const last = commentOnItem(PRD, "- **R4.** Admins can export the audit log.");
    expect(last.newContent).toContain("- **R4.** Admins can export the audit log.\n<!-- @draftmesh");

    const quoted = "> - a\n> - b\n\nAfter.\n";
    const q = commentOnItem(quoted, "- a");
    expect(q.newContent.startsWith("> - a\n> - b\n<!-- @draftmesh")).toBe(true);
  });
});

describe("issue #465 review: the list walk is for the block-comment shape only", () => {
  const TASKS = "- R1 done\n- R2 TBD\n- R3 done\n\nAfter.\n";

  function suggestOn(content: string, quote: string, near: number) {
    const body = {
      type: "suggestion",
      baseVersionId: "v-base",
      anchor: { quote, spliceByteOffset: near },
      payload: { op: "replace", replacement: "shipped" },
    } as AddMarkerBody;
    const res = computeAddMarker(content, body, DANA, "product/prd.md");
    if (!res.ok) throw new Error(`computeAddMarker failed: ${JSON.stringify(res)}`);
    return res;
  }

  it("a suggestion on a sub-item quote stays right after its item, and accepting after a later TBD item edits R2", () => {
    const res = suggestOn(TASKS, "TBD", TASKS.indexOf("TBD"));
    expect(res.newContent.startsWith("- R1 done\n- R2 TBD\n<!-- @draftmesh")).toBe(true);

    // A later edit adds "- R4 TBD" straight after R3 — which, had the marker
    // walked to the list's end, would sit BETWEEN R2 and the marker.
    const withR4 = res.newContent.replace("- R3 done\n", "- R3 done\n- R4 TBD\n");
    const decided = computeDecideSuggestion(withR4, res.marker.id, "accept", DANA);
    if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided)}`);
    expect(decided.newContent).toBe("- R1 done\n- R2 shipped\n- R3 done\n- R4 TBD\n\nAfter.\n");
  });

  it("a suggestion quoting a WHOLE item keeps the pre-#465 placement too", () => {
    const res = suggestOn(TASKS, "- R2 TBD", TASKS.indexOf("- R2 TBD"));
    expect(res.newContent.startsWith("- R1 done\n- R2 TBD\n<!-- @draftmesh")).toBe(true);
  });

  it("a comment on a sub-item quote keeps the pre-#465 placement", () => {
    const body = {
      type: "comment",
      baseVersionId: "v-base",
      anchor: { quote: "TBD", spliceByteOffset: TASKS.indexOf("TBD") },
      payload: { text: "When?" },
    } as AddMarkerBody;
    const res = computeAddMarker(TASKS, body, DANA, "product/prd.md");
    if (!res.ok) throw new Error(JSON.stringify(res));
    expect(res.newContent.startsWith("- R1 done\n- R2 TBD\n<!-- @draftmesh")).toBe(true);
  });

  it("a block quote cut at the 200-char cap still walks", () => {
    const long = `- ${"word ".repeat(60).trim()}`;
    const doc = `${long}\n- short\n\nAfter.\n`;
    const quote = long.slice(0, 200);
    const res = commentOnItemWithQuote(doc, quote);
    expect(lists(res.newContent)).toHaveLength(1);
    expect(res.newContent).toContain("- short\n<!-- @draftmesh");
  });
});

function commentOnItemWithQuote(content: string, quote: string) {
  const body = {
    type: "comment",
    baseVersionId: "v-base",
    anchor: { quote, spliceByteOffset: content.indexOf(quote) },
    payload: { text: "note" },
  } as AddMarkerBody;
  const res = computeAddMarker(content, body, DANA, "product/prd.md");
  if (!res.ok) throw new Error(`computeAddMarker failed: ${JSON.stringify(res)}`);
  return res;
}

describe("issue #465 review: several block comments after one list stack in anchor order", () => {
  const R1 = "- **R1.** Sign-in works offline.";
  const R4 = "- **R4.** Admins can export the audit log.";

  /** The anchors of the markers in document (spliceByteOffset) order. */
  function anchorsInOrder(content: string): Array<string | undefined> {
    return [...parseMarkers(content).annotations]
      .sort((a, b) => a.spliceByteOffset - b.spliceByteOffset)
      .map((a) => a.anchor);
  }

  it("R1 then R3, and R3 then R1, both give the envelopes in R1, R3 order", () => {
    for (const order of [
      [R1, R3],
      [R3, R1],
    ]) {
      let content = PRD;
      for (const item of order) content = commentOnItem(content, item).newContent;
      expect(anchorsInOrder(content), order.join(" then ")).toEqual([R1, R3]);
      expect(content).toContain(`${R4}\n<!-- @draftmesh`);
      expect(lists(content)).toHaveLength(1);
      expect(contentHash(content)).toBe(contentHash(PRD));
    }
  });

  it("three items in any order — the LAST item included — come out in document order", () => {
    for (const order of [
      [R4, R3, R1],
      [R3, R4, R1],
      [R1, R4, R3],
    ]) {
      let content = PRD;
      for (const item of order) content = commentOnItem(content, item).newContent;
      expect(anchorsInOrder(content), order.join(" then ")).toEqual([R1, R3, R4]);
      expect(contentHash(content)).toBe(contentHash(PRD));
    }
  });

  it("removing every marker restores the original bytes", () => {
    let content = PRD;
    for (const item of [R3, R1, R4]) content = commentOnItem(content, item).newContent;
    for (;;) {
      const first = parseMarkers(content).annotations[0];
      if (first === undefined) break;
      const next = removeMarkerSpan(content, first.spliceByteOffset);
      if (next === null) throw new Error("removeMarkerSpan miss");
      content = next;
    }
    expect(content).toBe(PRD);
  });
});
