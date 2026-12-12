// @vitest-environment jsdom
// #1458 verify round 2: selection-menu Suggest edit in code keeps whitespace as content (a tab replaced by spaces, a space by a line break), through the host.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Code } from "mdast";
import type { Node as PMNode } from "@tiptap/pm/model";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { computeAddMarker, computeDecideSuggestion } from "@draftmesh/engine/docs/marker-ops";
import { pmCodeSuggestRewrite, pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { inferCodeSuggestionOp as inferSuggestionOp } from "../../src/editor/suggestion-op";

const STAMP = { marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const }, commitAuthor: { name: "Aria", email: "aria@example.test" }, usedFallback: false };
const schema = buildPmSchema();

function hostAccept(source: string, quote: string, spliceByteOffset: number, payload: unknown): string {
  const added: any = computeAddMarker(source, { type: "suggestion", baseVersionId: "v1", anchor: { quote, spliceByteOffset }, payload } as never, STAMP as never, "a.md");
  if (!added.ok) return `<add refused: ${added.code}>`;
  const id = /"id":"([^"]+)"/.exec(added.newContent.slice(added.newContent.indexOf("@draftmesh")))![1]!;
  const decided: any = computeDecideSuggestion(added.newContent, id, "accept", STAMP as never);
  if (!decided.ok) return `<accept refused: ${decided.code}>`;
  return decided.newContent;
}
function codes(source: string): Code[] {
  return parseBlockMdast(source).children.filter((c): c is Code => c.type === "code");
}
function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** The selection-menu Suggest edit flow on code: select, type in the composer, submit, host accept. */
function composerAccept(source: string, selFrom: number, selTo: number, typed: string) {
  const parse = parseMarkdownToPm(source, schema);
  let idx = -1;
  parse.doc.forEach((c, _o, i) => {
    if (c.type.name === "codeBlock" && idx === -1) idx = i;
  });
  const base = posOf(parse.doc, idx) + 1;
  const res = pmSelectionToAnchor(parse.doc, base + selFrom, base + selTo, parse);
  if (!res.ok) return { error: `anchor: ${res.reason}` };
  const payload = inferSuggestionOp(res.hint.quote, typed);
  if (payload === null) return { error: "no-op" };
  const rewritten = pmCodeSuggestRewrite(parse, res.hint, payload);
  if (rewritten === null || "refused" in rewritten) return { error: JSON.stringify(rewritten) };
  const hosted = hostAccept(source, rewritten.anchor.quote, rewritten.anchor.spliceByteOffset, rewritten.payload);
  const text = parse.doc.child(idx).textContent;
  return { hosted, payload: rewritten.payload, got: codes(hosted)[0]?.value, expected: text.slice(0, selFrom) + typed + text.slice(selTo) };
}

describe("selection-menu Suggest edit in code: whitespace-only replacement", () => {
  it("replacing a tab indent with four spaces yields four spaces, not a deleted indent", () => {
    const source = "Intro.\n\n```py\nif x:\n\treturn 1\n```\n";
    const text = "if x:\n\treturn 1";
    const at = text.indexOf("\t");
    const r = composerAccept(source, at, at + 1, "    ");
    expect(r.got).toBe(r.expected);
  });

  it("replacing '; ' with a line break splits the line, not deletes it", () => {
    const source = "Intro.\n\n```js\nlet a = 1; let b = 2;\n```\n";
    const text = "let a = 1; let b = 2;";
    const at = text.indexOf("; ") + 1;
    const r = composerAccept(source, at, at + 1, "\n");
    expect(r.got).toBe(r.expected);
  });
});
