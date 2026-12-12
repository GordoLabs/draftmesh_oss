// #1466: a Suggest-mode region whose fine anchor fails falls back to a
// whole-block replace. When that block holds a marker envelope (a comment
// chip, another suggestion's envelope in a list), the whole-block quote holds
// `-->`, which the host's serializeMarker guard refuses (bad_request), and the
// suggestion used to vanish on leaving Suggest. It now lands on the minimal
// span the edit changes, or is refused on the client with a reason. Regions
// come from the real capture pipeline; descriptors go through the real wire
// mapping and the host's own add and accept.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "error").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { computeAddMarker, computeDecideSuggestion } from "@draftmesh/engine/docs/marker-ops";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import {
  PROSE_MARKER_SUGGEST_REASON,
  snapshotRegion,
  type SuggestSnapshotOutcome,
} from "../../src/editor/pm/pm-suggest-payload";
import { payloadFromDescriptor } from "../../src/editor/pm/pm-suggest-flush";
import { collectTextblocks, posAtOffset, textOffsetOf } from "./suggest-capture-driver";

const schema = buildPmSchema();
const STAMP = {
  marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const },
  commitAuthor: { name: "Aria", email: "aria@example.test" },
  usedFallback: false,
};
const CHIP = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';

type Descriptor = { op: string; anchor: string; replacement?: string; spliceByteOffset: number };

function markerIds(content: string): string[] {
  return [...content.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]!);
}

/** Add the descriptor as a suggestion marker on the host, then accept it; the accepted bytes, or why the host refused. */
function hostAccept(source: string, d: Descriptor): string {
  const before = new Set(markerIds(source));
  const added: any = computeAddMarker(
    source,
    {
      type: "suggestion",
      baseVersionId: "v1",
      anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
      payload: payloadFromDescriptor(d as never),
    } as never,
    STAMP as never,
    "a.md"
  );
  if (!added.ok) return `<add refused: ${added.code}>`;
  const id = markerIds(added.newContent).find((candidate) => !before.has(candidate));
  if (id === undefined) return "<add stored no new marker>";
  const decided: any = computeDecideSuggestion(added.newContent, id, "accept", STAMP as never);
  if (!decided.ok) return `<accept refused: ${decided.code}>`;
  return decided.newContent;
}

/** A suggestion envelope the host itself placed: `quote` replaced by `replacement`, added to `source`. */
function withSuggestion(source: string, quote: string, replacement: string): string {
  const added: any = computeAddMarker(
    source,
    {
      type: "suggestion",
      baseVersionId: "v1",
      anchor: { quote, spliceByteOffset: source.indexOf(quote) + quote.length },
      payload: { op: "replace", replacement },
    } as never,
    STAMP as never,
    "a.md"
  );
  if (!added.ok) throw new Error(`fixture suggestion refused: ${added.code}`);
  return added.newContent;
}

interface Driven {
  parse: ParseResult;
  doc: PMNode;
  outcomes: SuggestSnapshotOutcome[];
}

/** Capture an edit in textblock `tb` over its plain-text offsets [from, to), typing `text` (a delete when ""), and snapshot every region. */
function drive(source: string, tb: number, from: number, to: number, text: string): Driven {
  const parse = parseMarkdownToPm(source, schema);
  let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const range = collectTextblocks(state.doc)[tb]!;
  const a = posAtOffset(state.doc, range.from, range.to, from);
  const b = posAtOffset(state.doc, range.from, range.to, to);
  const tr = text === "" ? buildDeleteCaptureTr(state, a, b, 1) : buildTypeOverTr(state, a, b, text);
  if (tr === null) throw new Error("capture builder returned null");
  state = state.apply(tr);
  const outcomes = scanPendingRegions(state.doc).map((region) => snapshotRegion(state.doc, region, parse));
  return { parse, doc: state.doc, outcomes };
}

function descriptorOf(outcome: SuggestSnapshotOutcome): Descriptor & { blockFallback: boolean } {
  if (outcome === null || "refused" in outcome) throw new Error(`expected a descriptor, got ${JSON.stringify(outcome)}`);
  return outcome;
}

describe("#1466 — a whole-block fallback over a marker envelope", () => {
  it("the issue's repro: deleting across the bold boundary beside a comment chip lands on a narrower anchor", () => {
    const source = `**bold** middle ${CHIP} tail.\n`;
    const { outcomes } = drive(source, 0, 0, 6, ""); // "bold m"
    expect(outcomes).toHaveLength(1);
    const d = descriptorOf(outcomes[0]!);
    expect(d.anchor).not.toContain("-->");
    expect(d.anchor).not.toContain(CHIP);
    expect(d.blockFallback).toBe(false);
    // The host stores it, and accepting it yields the block with the edit
    // applied — the chip untouched.
    expect(hostAccept(source, d)).toBe(`iddle ${CHIP} tail.\n`);
  });

  it("a type-over across the bold boundary beside a chip lands too, with the intended bytes on accept", () => {
    const source = `Intro **bold** middle ${CHIP} tail.\n`;
    const { outcomes } = drive(source, 0, 8, 12, "X"); // "ld m" -> "X"
    expect(outcomes).toHaveLength(1);
    const d = descriptorOf(outcomes[0]!);
    expect(d.anchor).not.toContain("-->");
    expect((d.replacement ?? "")).not.toContain("-->");
    expect(hostAccept(source, d)).toBe(`Intro **bo**Xiddle ${CHIP} tail.\n`);
  });

  it("a list holding another suggestion's envelope: the fallback no longer quotes it, and the accept edits only the item", () => {
    const base = "- first **bold** item\n- second words here\n";
    const source = withSuggestion(base, "words", "WORDS");
    // The host placed the existing suggestion's envelope inside the list block.
    const parse = parseMarkdownToPm(source, schema);
    const listBlock = parse.blocks[0]!;
    expect(source.slice(listBlock.from, listBlock.to)).toContain('"type":"suggestion"');

    const text = "first bold item";
    const at = text.indexOf("bold");
    const { outcomes } = drive(source, 0, at, at + 6, ""); // "bold i", across the closing `**`
    expect(outcomes).toHaveLength(1);
    const d = descriptorOf(outcomes[0]!);
    expect(d.anchor).not.toContain("-->");
    // The item lost "bold i"; the other suggestion's envelope and the second
    // item are byte for byte as they were.
    expect(hostAccept(source, d)).toBe(source.replace("**bold** i", ""));
  });

  it("a block with no marker envelope keeps the whole-block replace byte for byte", () => {
    const source = "**bold** middle tail.\n";
    const { outcomes } = drive(source, 0, 0, 6, "");
    const d = descriptorOf(outcomes[0]!);
    expect(d.blockFallback).toBe(true);
    expect(d.anchor).toBe("**bold** middle tail.");
    expect(d.op).toBe("replace");
    expect(hostAccept(source, d)).toBe("iddle tail.\n");
  });

  it("an edit beside a chip in a changed-span block (a literal autolink) lands with the intended bytes", () => {
    const source = `See https://example.com middle ${CHIP} tail.\n`;
    const at = "See https://example.com ".length;
    const { outcomes } = drive(source, 0, at, at + 6, "core"); // "middle" -> "core"
    expect(outcomes).toHaveLength(1);
    const d = descriptorOf(outcomes[0]!);
    expect(d.anchor).not.toContain("-->");
    expect(hostAccept(source, d)).toBe(`See https://example.com core ${CHIP} tail.\n`);
  });

  it("a quote that cannot avoid `-->` is refused on the client with the prose reason, never sent", () => {
    // A literal `-->` in prose is no marker region, but the host refuses any
    // marker body holding it all the same.
    const source = "Flow a --> b here.\n";
    const doc = parseMarkdownToPm(source, schema).doc;
    const range = collectTextblocks(doc)[0]!;
    const at = textOffsetOf(doc, range.from, range.to, "-->");
    const { outcomes } = drive(source, 0, at, at + 3, "");
    expect(outcomes).toEqual([{ refused: true, reason: PROSE_MARKER_SUGGEST_REASON }]);
    // Sent as it stood, the host would have refused it.
    expect(hostAccept(source, { op: "delete", anchor: "-->", spliceByteOffset: source.indexOf("-->") + 3 })).toBe(
      "<add refused: bad_request>"
    );
  });

  it("no outcome for a region beside an envelope is ever a descriptor holding `-->`", () => {
    const source = `**bold** middle ${CHIP} tail and **more** end.\n`;
    const doc = parseMarkdownToPm(source, schema).doc;
    const range = collectTextblocks(doc)[0]!;
    const plain = "bold middle  tail and more end.".length;
    expect(posAtOffset(doc, range.from, range.to, plain)).toBeGreaterThan(0);
    for (const [from, to] of [
      [0, 6],
      [2, 10],
      [10, 14],
      [14, 20],
      [18, 26],
      [24, 31],
    ] as const) {
      for (const text of ["", "Z"]) {
        const { outcomes } = drive(source, 0, from, to, text);
        for (const outcome of outcomes) {
          expect(outcome).not.toBeNull();
          if (outcome === null || "refused" in outcome) continue;
          expect(outcome.anchor).not.toContain("-->");
          expect(outcome.replacement ?? "").not.toContain("-->");
          expect(hostAccept(source, outcome).startsWith("<")).toBe(false);
        }
      }
    }
  });
});
