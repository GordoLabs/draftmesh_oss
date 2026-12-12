// #1407 Phase 3 ("one-model editor — corpus test first"): measure, over a
// REAL corpus of markdown documents, how losslessly the current ProseMirror
// projection round-trips, so the one-model rewrite's design rests on numbers.
//
// Skipped when DM_EDITOR_CORPUS is unset; set to anything but an existing
// directory, it FAILS (a mistyped path must not read as a green run). Every
// .md / .markdown file under it (any case, recursively, following symlinks
// with a realpath cycle guard) is one document; every other file is counted
// by extension so exclusions are visible. Files are decoded as strict UTF-8
// with a leading BOM KEPT, so the invariants run against the real bytes. The
// corpus never lives in this repo — see scripts/editor-corpus.sh for building
// one from a workspace export zip or a disk mirror. DM_EDITOR_CORPUS_REPORT,
// when set, receives a JSON report.
//
// Per document:
//   1. (HARD) No-op round trip is byte-identical.
//   2. (HARD) Edit-elsewhere: typing into one editable top-level block leaves
//      every byte before and after that block identical, and the number of
//      `@draftmesh` envelopes outside it (and in the whole file) unchanged.
//      When the edited block itself carries envelopes and the edit point is
//      outside them, their BYTES (in order) survive unchanged in the output.
//      At most EDITS_PER_DOC blocks per document: first, last and evenly
//      spaced between (deterministic).
//      (MEASUREMENT) In-block: the block's output against its source slice
//      with the typed text spliced at the edit point (located through mdast,
//      independently of the output): exact, or rewritten under a category
//      computed by classifyRoundTripDiff.
//      (MEASUREMENT, #1451 U2) Splice: whether the edited block was written
//      by pm-splice.ts's splice of its unchanged parts or by a counted
//      whole-block fallback, by reason.
//   3. (MEASUREMENT) Forced re-serialization and the remaining islands. Since
//      #1455 (U3.0) md-to-pm.ts's `acceptConverted` makes a converted block
//      editable by one of three arms: (1) serializeBlockNode reproduces the
//      slice, (2) the #760 legacy serializer does (pinned), (3) the bytes
//      serializeBlockNode writes re-project to the same node. Islands are the
//      blocks that fail conversion or fail all three arms. Views:
//        accepted — every editable block by the arm that accepted it
//                   (`blocks.editableByArm`).
//        literal  — every editable block, deep-copied (fresh node identity, so
//                   no verified-row or cell cache answers) and re-serialized
//                   with serializeBlockNode. Arms 1 and 2 pass it by
//                   construction; an arm-3 block FAILS it by design (its bytes
//                   are kept by the clean slice and the splice, not by this
//                   serializer), so the failures here are the arm-3 count by
//                   category; tables are the one path whose probe (`{ source }`)
//                   differs from the dirty path (reparse guard).
//        unprobed — every island md-to-pm.ts DEGRADED (an EDITABLE_KINDS
//                   block that failed conversion or acceptance), re-projected
//                   with acceptance switched off (the serializer module is
//                   wrapped below and answers the slice, so arm 1 accepts and
//                   arm 3 never runs while capturing), so the output is
//                   exactly what a dirty save's fallback would write if that
//                   block were modelled. Conversion that throws is classified
//                   by the mdast constructs present. Each such island is filed
//                   under ONE cause (`blocks.islandsByCause`):
//                   `conversion-unsupported` (a construct the schema cannot
//                   hold; by construct in `unsupportedByConstruct`) or
//                   `acceptance-refused` (converted, but no arm accepted it).
//                   Since #1457 task items and a quote, table or code block
//                   inside a list item convert, so they are not constructs
//                   here; a list item still is when it is empty
//                   (`listItem(empty)`), its content starts on a later line
//                   (`listItem(blank-start)`) or with a block other than a
//                   paragraph (`listItem(starts-with:X)`), or it holds
//                   another child (`listItem>X`); a refusal on its lead, gap
//                   or checkbox bytes lands in `shape(other)`.
//        naive    — every block, mdast -> mdast-util-to-markdown with GFM and
//                   no source-style bookkeeping: the floor a "just model
//                   everything" rewrite starts from.
//        splice   — every acceptance-refused island the unprobed view
//                   re-projected to a node: that node edited in its first text
//                   run and written through pm-splice.ts (the probe alone), so
//                   the count says how many of the REMAINING islands the splice
//                   could still write if their acceptance were widened.
//      Failures are tallied by node type and filed under a reason category
//      computed by classifyRoundTripDiff — never document text.
//   4. (MEASUREMENT) Stability: does the edited block re-project to the same
//      node (sameNode / sameText / differentText / becameIsland /
//      blockCountChanged)? Alongside it a SANITY check, reported but not
//      asserted: serialize(parse(serialize(edited))) === serialize(edited).
//      That re-serializes a freshly parsed, clean document, which copies its
//      source bytes, so it cannot fail independently of invariant 1.
//   5. (MEASUREMENT) Span builder (one-model editor U1, #1451): the doc
//      mdast-to-pm.ts builds from ONE whole-document mdast parse, against
//      md-to-pm.ts's: top-level blocks that .eq(), disagreements by category
//      (`<projected type>-><built type>:<reason>`), and span-invariant
//      violations (spanInvariantViolations). A builder THROW is hard: it fails
//      the document and lands in its per-file failures.
//
// Nothing this file prints, asserts or reports carries document text: only
// file paths, offsets, node types, counts and categories.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Nodes, Root } from "mdast";
import { toMarkdown } from "mdast-util-to-markdown";
import { gfmToMarkdown } from "mdast-util-gfm";

import { buildPmSchema, EDITABLE_KINDS } from "../../src/editor/pm/pm-schema";
import { parseMarkdownFragment, parseMarkdownToPm, parseMarkdownToPmProgressive, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { hydrateParse } from "../../src/editor/pm/pm-hydrate";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { type SpliceOutcome, spliceSerializeBlock } from "../../src/editor/pm/pm-splice";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import {
  classifyRoundTripDiff,
  compareTopLevel,
  countEnvelopes,
  EDIT_TEXT,
  editBlock,
  firstDiffOffset,
  hasTextDescendant,
  spanInvariantViolations,
} from "./roundtrip-helpers";

// -- Probe capture -------------------------------------------------------------
//
// While `capture.active`, the serializer entry points md-to-pm.ts calls for its
// round-trip probe record what they WOULD write (or the error they throw) and
// answer `capture.slice`, so the probe passes and the unprobed projection's
// output is observable. Inactive, they are the real functions.
const capture = vi.hoisted(() => ({
  active: false,
  slice: "",
  calls: [] as Array<{ nodeType: string; node: PMNode; out: string | null; error: string | null }>,
}));

vi.mock("../../src/editor/pm/pm-block-serialize", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/editor/pm/pm-block-serialize")>();
  const record = (nodeType: string, node: PMNode, run: () => string): void => {
    try {
      capture.calls.push({ nodeType, node, out: run(), error: null });
    } catch (error) {
      capture.calls.push({ nodeType, node, out: null, error: error instanceof Error ? error.name : "unknown" });
    }
  };
  return {
    ...real,
    serializeBlockNode: (node: PMNode): string => {
      if (!capture.active) return real.serializeBlockNode(node);
      record(node.type.name, node, () => real.serializeBlockNode(node));
      return capture.slice;
    },
    serializeTableNode: (node: PMNode, options: { source?: string } = {}): string => {
      if (!capture.active) return real.serializeTableNode(node, options);
      // The dirty path: no `source`, so the reparse guard runs.
      record("table", node, () => real.serializeTableNode(node));
      return capture.slice;
    },
  };
});

const CORPUS_DIR = process.env["DM_EDITOR_CORPUS"] ?? "";
const REPORT_PATH = process.env["DM_EDITOR_CORPUS_REPORT"] ?? "";
/** Set at all: the suite runs (and fails when the path is not a directory). */
const CORPUS_SET = CORPUS_DIR !== "";
const CORPUS_IS_DIR = CORPUS_SET && existsSync(CORPUS_DIR) && statSync(CORPUS_DIR).isDirectory();

/** Edit-elsewhere cap per document (invariant 2 and 4). */
const EDITS_PER_DOC = 8;

/**
 * Known live editor bugs: corpus paths whose HARD invariant fails, each
 * naming its bug. A listed document runs as `it.fails`, so it goes red the
 * day the bug is fixed and the entry must be removed. Empty: no hard
 * invariant failed on the 2026-11-06 DraftMesh Docs snapshot.
 */
const KNOWN_BUGS: Readonly<Record<string, string>> = {};

function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

const MARKDOWN_EXT = /\.(md|markdown)$/i;

type Walk = { markdown: string[]; otherByExtension: Record<string, number>; symlinkCyclesSkipped: number };

/**
 * Every markdown file under `dir`, following symlinked files and directories
 * (a directory whose realpath is already on the walk is skipped, so a cycle
 * terminates), plus a count of every other file by lowercased extension.
 */
function walkCorpus(dir: string): Walk {
  const walk: Walk = { markdown: [], otherByExtension: {}, symlinkCyclesSkipped: 0 };
  const seenDirs = new Set<string>();
  const visit = (current: string): void => {
    const real = realpathSync(current);
    if (seenDirs.has(real)) {
      walk.symlinkCyclesSkipped++;
      return;
    }
    seenDirs.add(real);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      let stat;
      try {
        stat = statSync(full); // follows symlinks
      } catch {
        bump(walk.otherByExtension, "(broken-symlink)");
        continue;
      }
      if (stat.isDirectory()) visit(full);
      else if (stat.isFile() && MARKDOWN_EXT.test(entry.name)) walk.markdown.push(full);
      else if (stat.isFile()) bump(walk.otherByExtension, path.extname(entry.name).toLowerCase() || "(none)");
      else bump(walk.otherByExtension, "(not-a-file)");
    }
  };
  visit(dir);
  walk.markdown.sort();
  return walk;
}
const walk: Walk = CORPUS_IS_DIR ? walkCorpus(CORPUS_DIR) : { markdown: [], otherByExtension: {}, symlinkCyclesSkipped: 0 };
const files = walk.markdown;
const schema = buildPmSchema();
/** #1451 U1b inv6: a second schema, so progressive parses miss `schema`'s parse memo. */
const progressiveSchema = buildPmSchema();

// -- Tallies -------------------------------------------------------------------

type PassFail = { pass: number; fail: number };
type Failure = { inv: string; category: string; nodeType: string; offset: number };

const tally = (map: Record<string, PassFail>, key: string, ok: boolean): void => {
  const entry = (map[key] ??= { pass: 0, fail: 0 });
  if (ok) entry.pass++;
  else entry.fail++;
};

const report = {
  corpus: {
    docsFound: files.length,
    docsAttempted: 0,
    docsWithHardFailure: 0,
    docsWithLeadingBom: 0,
    otherFilesByExtension: walk.otherByExtension,
    symlinkCyclesSkipped: walk.symlinkCyclesSkipped,
    readErrors: [] as string[],
    parseErrors: [] as string[],
  },
  caps: { editsPerDoc: EDITS_PER_DOC, editSelection: "first, last and evenly spaced editable-with-text blocks" },
  blocks: {
    total: 0,
    byPmType: {} as Record<string, number>,
    byKind: {} as Record<string, number>,
    editable: 0,
    editableWithText: 0,
    editableNoTextByPmType: {} as Record<string, number>,
    /** #1455: editable blocks by the acceptance arm that accepted them. */
    editableByArm: { roundTrip: 0, legacyPinned: 0, reprojected: 0, notConverted: 0 },
    islands: 0,
    islandsByReason: {} as Record<string, number>,
    /** #1455: every degraded island under one cause (see the header, view "unprobed"). */
    islandsByCause: {} as Record<string, number>,
  },
  inv1NoOp: { pass: 0, fail: 0 },
  inv2EditElsewhere: {
    editsAttempted: 0,
    pass: 0,
    fail: 0,
    blocksEditedByPmType: {} as Record<string, number>,
    categories: {} as Record<string, number>,
    // Measurement: the edited block's bytes against source-with-the-edit-spliced-in.
    inBlock: {
      exact: 0,
      rewritten: 0,
      spliceUnresolved: 0,
      rewrittenByCategory: {} as Record<string, number>,
      rewrittenByPmType: {} as Record<string, number>,
      /**
       * #1455 fix round: the in-block measurement split by the edited block's
       * acceptance arm (arm 1/2 were editable before #1455; arm 3 is the
       * range's `reprojected` flag), each rewrite filed under
       * `<how the block was written>:<diff category>`. The before-#1455
       * figure for "rewritten" (3) was all arm 1/2 with the splice off.
       */
      byArm: {
        "arm1/2": { exact: 0, rewritten: 0, causes: {} as Record<string, number> },
        arm3: { exact: 0, rewritten: 0, causes: {} as Record<string, number> },
      },
    },
    // Edited blocks that carry `@draftmesh` envelopes of their own.
    envelopeBearing: { edits: 0, editInsideEnvelope: 0, bytesChecked: 0, bytesPreserved: 0 },
  },
  // #1451 U2: how the edited block of each invariant-2 edit was written.
  inv2Splice: { edits: 0, spliced: 0, fallback: 0, fallbackByReason: {} as Record<string, number> },
  inv3Forced: {
    literal: { blocksForcedDirty: 0, byPmType: {} as Record<string, PassFail>, categories: {} as Record<string, number> },
    unprobed: {
      islandsAttempted: 0,
      byPmType: {} as Record<string, PassFail>,
      byKind: {} as Record<string, PassFail>,
      categories: {} as Record<string, number>,
      unsupportedByConstruct: {} as Record<string, number>,
    },
    naive: { blocks: 0, byKind: {} as Record<string, PassFail>, categories: {} as Record<string, number> },
  },
  // #1451 U2 (evidence for U3): the unprobed islands, each edited in its first
  // text run and written through the splice. "spliced" = the probe passed.
  inv3Splice: {
    islands: 0,
    spliced: 0,
    fallback: 0,
    fallbackByReason: {} as Record<string, number>,
    byPmType: {} as Record<string, PassFail>,
  },
  inv4Stability: {
    // The measurement: how the edited block re-projects after a save + reload.
    reprojection: {
      checked: 0,
      sameNode: 0,
      becameIsland: 0,
      /** Same text content, different node (marks/attrs/structure). */
      sameText: 0,
      differentText: 0,
      blockCountChanged: 0,
      differentTextCategories: {} as Record<string, number>,
    },
    /** Sanity only (cannot fail independently of invariant 1): reported, not asserted. */
    sanityReserialize: { checked: 0, pass: 0, fail: 0 },
  },
  perFile: [] as Array<{ file: string; failures: Failure[] }>,
  inv5Spans: {
    docs: 0,
    /** Builder threw (hard: the document fails). */
    threw: 0,
    blocks: 0,
    agree: 0,
    disagree: 0,
    disagreementsByCategory: {} as Record<string, number>,
    docsWithDisagreement: 0,
    spanViolations: 0,
    spanViolationsByCategory: {} as Record<string, number>,
    docsWithSpanViolation: 0,
  },
  // #1451 U1b (spec D11): a progressive parse (only the first block eager),
  // hydrated in a scrambled order through pm-hydrate.ts's own baseline step.
  inv6Progressive: {
    docs: 0,
    pendingBlocks: 0,
    /** Serialization equals the source at the start, halfway and the end (hard). */
    serializeChecks: 0,
    serializeFail: 0,
    /** Fully hydrated doc `.eq` the full parse and every range equal (hard). */
    fullMatch: 0,
    fullMismatch: 0,
  },
};

// -- Classification of conversions that throw -----------------------------------

const SUPPORTED_MDAST = new Set([
  "root", "paragraph", "heading", "text", "strong", "emphasis", "inlineCode", "link", "image", "break",
  "blockquote", "list", "listItem", "table", "tableRow", "tableCell", "thematicBreak", "html",
  // #1458: a top-level code block (one nested in a quote or a list item is
  // still filed under `listItem>code` / the quote's shape below).
  "code",
]);

/** The block children md-to-pm.ts's convertListItem converts (#1457). */
const LIST_ITEM_CHILDREN = new Set(["paragraph", "list", "blockquote", "table", "code"]);

/** Why the projection could not convert `slice`: the unsupported mdast constructs it holds. */
function unsupportedConstructs(slice: string): string {
  let root: Root;
  try {
    root = parseBlockMdast(slice);
  } catch {
    return "mdast-parse-threw";
  }
  if (root.children.length !== 1) return "multiple-top-level-nodes";
  const found = new Set<string>();
  const visit = (node: Nodes): void => {
    if (!SUPPORTED_MDAST.has(node.type)) found.add(node.type);
    if (node.type === "html" && !/^<!--\s*@draftmesh\{/.test(node.value)) found.add("html(non-marker)");
    if (node.type === "link") {
      const at = node.position?.start.offset;
      const lead = at === undefined ? "" : slice[at];
      if (lead !== "[" && lead !== "<") found.add("link(gfm-autolink-literal)");
    }
    if (node.type === "listItem") {
      // md-to-pm.ts readItemSource / convertListItem's refusals that mdast shows.
      const first = node.children[0];
      if (first === undefined) found.add("listItem(empty)");
      else if (first.position !== undefined && node.position !== undefined && first.position.start.line > node.position.start.line) {
        found.add("listItem(blank-start)");
      } else if (first.type !== "paragraph") {
        found.add(`listItem(starts-with:${first.type})`);
      }
      for (const child of node.children) {
        if (!LIST_ITEM_CHILDREN.has(child.type)) found.add(`listItem>${child.type}`);
      }
    }
    if (node.type === "inlineCode") {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      const span = from === undefined || to === undefined ? "" : slice.slice(from, to);
      if (span !== "`" + node.value + "`" && span !== "`" + node.value.replace(/\|/g, "\\|") + "`") found.add("inlineCode(non-canonical)");
    }
    if ("children" in node) for (const child of node.children as Nodes[]) visit(child);
  };
  visit(root);
  if (found.size === 0 && root.children[0]!.type === "table") return "table(layout)";
  return found.size === 0 ? "shape(other)" : [...found].sort().join("+");
}

/** Naive baseline: the slice through mdast and back with GFM, no style bookkeeping. */
function naiveRoundTrip(slice: string): string | null {
  try {
    const out = toMarkdown(parseBlockMdast(slice), { extensions: [gfmToMarkdown()] });
    return out.endsWith("\n") ? out.slice(0, -1) : out;
  } catch {
    return null;
  }
}

function pickEvenly(indices: number[], cap: number): number[] {
  if (indices.length <= cap) return indices;
  const picked = new Set<number>();
  for (let k = 0; k < cap; k++) picked.add(indices[Math.round((k * (indices.length - 1)) / (cap - 1))]!);
  return [...picked];
}

/** Strict UTF-8, a leading BOM KEPT (the default decoder strips it, hiding it from every invariant). */
function decodeUtf8(file: string): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
}

/** [from, to) of every complete `@draftmesh` envelope comment in `text`, in order. */
function envelopeSpans(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /<!--\s*@draftmesh\{[\s\S]*?-->/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) out.push([m.index, m.index + m[0].length]);
  return out;
}

/**
 * The source offset (within `slice`) equivalent to the edit point
 * editPositionForBlock picks: one character into the block's first text run.
 * Located through mdast, independently of the serializer's output: the first
 * `text` or `inlineCode` node in document order, past its first source
 * character (a backslash escape or a character reference counts as one
 * character). Null when the first character cannot be matched to the source.
 */
function sourceEditOffset(slice: string): number | null {
  let root: Root;
  try {
    root = parseBlockMdast(slice);
  } catch {
    return null;
  }
  let found: Nodes | null = null;
  const visit = (node: Nodes): void => {
    if (found !== null) return;
    if ((node.type === "text" || node.type === "inlineCode" || node.type === "code") && node.value.length > 0) {
      found = node;
      return;
    }
    if ("children" in node) for (const child of node.children as Nodes[]) visit(child);
  };
  visit(root);
  const node = found as Nodes | null;
  if (node === null || (node.type !== "text" && node.type !== "inlineCode" && node.type !== "code")) return null;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return null;
  const first = node.value[0]!;
  let at = start;
  if (node.type === "code") {
    // #1458: past a fenced block's opening line (an indented block's first
    // line starts with its prefix), the first character of the code.
    const contentStart = /^[`~]/.test(slice.slice(start)) ? slice.indexOf("\n", start) + 1 : start;
    at = contentStart === 0 && /^[`~]/.test(slice.slice(start)) ? -1 : slice.indexOf(first, contentStart);
    if (at < 0 || at >= end) return null;
    return at + 1;
  }
  if (node.type === "inlineCode") {
    at = slice.indexOf(first, start);
    if (at < 0 || at >= end) return null;
    return at + 1;
  }
  if (slice[at] === first) return at + 1;
  if (slice[at] === "\\" && slice[at + 1] === first) return at + 2;
  if (slice[at] === "&") {
    const semi = slice.indexOf(";", at);
    return semi < 0 || semi >= end ? null : semi + 1;
  }
  return null;
}

// -- One document ----------------------------------------------------------------

/** Run all four invariants over one document; return its failures (hard and measured). */
function runDocument(rel: string, source: string): Failure[] {
  const failures: Failure[] = [];
  const parse = parseMarkdownToPm(source, schema);
  const { blocks, doc } = parse;

  // Invariant 1: no-op.
  const noop = serializeDocument(parse, doc);
  if (noop === source) report.inv1NoOp.pass++;
  else {
    report.inv1NoOp.fail++;
    failures.push({ inv: "1", category: classifyRoundTripDiff(source, noop) ?? "other", nodeType: "doc", offset: firstDiffOffset(source, noop) });
  }

  // Block census + invariant 3.
  const editableWithText: number[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const node = doc.child(i);
    const slice = source.slice(block.from, block.to);
    report.blocks.total++;
    bump(report.blocks.byPmType, node.type.name);
    bump(report.blocks.byKind, block.kind);

    // Naive baseline over every block.
    report.inv3Forced.naive.blocks++;
    const naive = naiveRoundTrip(slice);
    const naiveCategory = naive === null ? "serialize-threw" : classifyRoundTripDiff(slice, naive, block.kind === "Table" ? "table" : "");
    tally(report.inv3Forced.naive.byKind, block.kind, naiveCategory === null);
    if (naiveCategory !== null) bump(report.inv3Forced.naive.categories, naiveCategory);

    if (block.editable) {
      report.blocks.editable++;
      if (hasTextDescendant(doc, i)) {
        report.blocks.editableWithText++;
        editableWithText.push(i);
      } else {
        bump(report.blocks.editableNoTextByPmType, node.type.name);
      }
      // Which acceptance arm made it editable (#1455). Rules and other
      // non-acceptConverted editables answer arm 1 or "notConverted".
      let roundTrips = false;
      try {
        roundTrips = serializeBlockNode(node) === slice;
      } catch {
        roundTrips = false;
      }
      // Arm 3 is the range's own flag (#1455 fix round), never inferred.
      if (block.reprojected === true) report.blocks.editableByArm.reprojected++;
      else if (node.attrs[LEGACY_SERIALIZATION_ATTR] === true) report.blocks.editableByArm.legacyPinned++;
      else if (roundTrips) report.blocks.editableByArm.roundTrip++;
      else report.blocks.editableByArm.notConverted++;
      // Literal: deep copy (fresh identity), re-serialize, compare.
      report.inv3Forced.literal.blocksForcedDirty++;
      let out: string | null = null;
      try {
        out = serializeBlockNode(schema.nodeFromJSON(node.toJSON()));
      } catch {
        out = null;
      }
      const category = out === null ? "serialize-threw" : classifyRoundTripDiff(slice, out, node.type.name);
      tally(report.inv3Forced.literal.byPmType, node.type.name, category === null);
      if (category !== null) {
        bump(report.inv3Forced.literal.categories, category);
        failures.push({ inv: "3-literal", category, nodeType: node.type.name, offset: block.from + (out === null ? 0 : firstDiffOffset(slice, out)) });
      }
      continue;
    }

    // An island.
    report.blocks.islands++;
    // md-to-pm.ts refines a GFM table found inside a Lezer Paragraph to kind
    // "Table"; an island of that kind is a degraded table, not a kind the
    // projection never tries.
    if (!EDITABLE_KINDS.has(block.kind) && block.kind !== "Table") {
      bump(report.blocks.islandsByReason, `non-editable-kind:${block.kind}`);
      continue;
    }
    bump(report.blocks.islandsByReason, `degraded:${block.kind}`);

    // Unprobed: re-project with the probe switched off.
    report.inv3Forced.unprobed.islandsAttempted++;
    capture.calls = [];
    capture.slice = slice;
    capture.active = true;
    let childCount = 0;
    try {
      childCount = parseMarkdownFragment(slice, schema).childCount;
    } finally {
      capture.active = false;
    }
    const call = childCount === 1 ? capture.calls[0] : undefined;
    if (call === undefined) {
      const construct = childCount === 1 ? unsupportedConstructs(slice) : "multiple-top-level-nodes";
      const category = `unsupported:${construct}`;
      bump(report.blocks.islandsByCause, "conversion-unsupported");
      bump(report.inv3Forced.unprobed.unsupportedByConstruct, construct);
      bump(report.inv3Forced.unprobed.categories, "conversion-unsupported");
      tally(report.inv3Forced.unprobed.byPmType, "(unconverted)", false);
      tally(report.inv3Forced.unprobed.byKind, block.kind, false);
      failures.push({ inv: "3-unprobed", category, nodeType: block.kind, offset: block.from });
      continue;
    }
    bump(report.blocks.islandsByCause, "acceptance-refused");
    const category = call.out === null ? "serialize-threw" : classifyRoundTripDiff(slice, call.out, call.nodeType);
    tally(report.inv3Forced.unprobed.byPmType, call.nodeType, category === null);
    tally(report.inv3Forced.unprobed.byKind, block.kind, category === null);
    if (category !== null) {
      bump(report.inv3Forced.unprobed.categories, category);
      failures.push({ inv: "3-unprobed", category, nodeType: call.nodeType, offset: block.from + (call.out === null ? 0 : firstDiffOffset(slice, call.out)) });
    }

    // Splice (measured): the forced node, edited in its first text run, through
    // pm-splice.ts against its own slice — U3's dirty path for this island.
    const forcedDoc = schema.nodes.doc!.create(null, [call.node]);
    if (call.out !== null && hasTextDescendant(forcedDoc, 0)) {
      const inv3Splice = report.inv3Splice;
      inv3Splice.islands++;
      const outcomes: SpliceOutcome[] = [];
      try {
        const current = editBlock(schema, forcedDoc, 0).child(0);
        spliceSerializeBlock(current, call.node, slice, schema, (o) => outcomes.push(o));
      } catch (error) {
        // The fallback's serializeBlockNode threw (as the unprobed view saw).
        outcomes.push({ kind: "fallback", reason: "render-threw", construct: error instanceof Error ? error.name : "unknown" });
      }
      const result = outcomes[0];
      const spliced = result?.kind === "spliced";
      tally(inv3Splice.byPmType, call.nodeType, spliced);
      if (spliced) inv3Splice.spliced++;
      else {
        inv3Splice.fallback++;
        bump(inv3Splice.fallbackByReason, result === undefined ? "no-outcome" : result.kind === "fallback" ? result.reason : "unknown");
      }
    }
  }

  // Invariants 2 and 4 over a deterministic sample of editable blocks.
  const sourceEnvelopes = countEnvelopes(source);
  for (const index of pickEvenly(editableWithText, EDITS_PER_DOC)) {
    const block = blocks[index]!;
    const nodeType = doc.child(index).type.name;
    report.inv2EditElsewhere.editsAttempted++;
    bump(report.inv2EditElsewhere.blocksEditedByPmType, nodeType);
    const fail2 = (category: string, offset: number): void => {
      report.inv2EditElsewhere.fail++;
      bump(report.inv2EditElsewhere.categories, category);
      failures.push({ inv: "2", category, nodeType, offset });
    };

    let edited: PMNode;
    let out: string;
    const outcomes: SpliceOutcome[] = [];
    try {
      edited = editBlock(schema, doc, index);
      out = serializeDocument(parse, edited, { spliceObserver: (o) => outcomes.push(o) });
    } catch (error) {
      fail2(`threw:${error instanceof Error ? error.name : "unknown"}`, block.from);
      continue;
    }
    // Splice (measured): one dirty block, so one outcome.
    const inv2Splice = report.inv2Splice;
    inv2Splice.edits++;
    for (const outcome of outcomes) {
      if (outcome.kind === "spliced") inv2Splice.spliced++;
      else {
        inv2Splice.fallback++;
        bump(inv2Splice.fallbackByReason, `${outcome.reason}@${outcome.construct}`);
      }
    }
    const before = source.slice(0, block.from);
    const after = source.slice(block.to);
    if (out.length < before.length + after.length || !out.startsWith(before)) {
      fail2("bytes-before-block-changed", firstDiffOffset(before, out));
      continue;
    }
    if (!out.endsWith(after)) {
      fail2("bytes-after-block-changed", block.to);
      continue;
    }
    const middle = out.slice(before.length, out.length - after.length);
    // The typed text, not its trailing space: inside an emphasis run that
    // space is written `&#x20;` (a closing delimiter cannot follow
    // whitespace), which is correct markdown, not a lost edit.
    if (!middle.includes(EDIT_TEXT.trim())) {
      fail2("edit-not-in-block", block.from);
      continue;
    }
    const outsideOut = countEnvelopes(out.slice(0, before.length)) + countEnvelopes(out.slice(out.length - after.length));
    if (outsideOut !== countEnvelopes(before) + countEnvelopes(after)) {
      fail2("envelopes-outside-changed", block.from);
      continue;
    }
    if (countEnvelopes(out) !== sourceEnvelopes) {
      fail2("envelopes-in-block-changed", block.from);
      continue;
    }

    // In-block: the expected bytes are the source slice with the typed text
    // spliced at the edit point; the edit point comes from mdast, not from
    // where the output happens to carry the text.
    const slice = source.slice(block.from, block.to);
    const at = sourceEditOffset(slice);

    // The block's own envelopes: when the edit point is outside every one of
    // them, their bytes survive in order. (PM models an envelope as an atom,
    // so an unresolved edit point cannot be inside one either.)
    const spans = envelopeSpans(slice);
    if (spans.length > 0) {
      const bearing = report.inv2EditElsewhere.envelopeBearing;
      bearing.edits++;
      if (at !== null && spans.some(([from, to]) => at > from && at < to)) bearing.editInsideEnvelope++;
      else {
        bearing.bytesChecked++;
        const want = spans.map(([from, to]) => slice.slice(from, to));
        const got = envelopeSpans(middle).map(([from, to]) => middle.slice(from, to));
        if (want.length !== got.length || want.some((env, k) => env !== got[k])) {
          fail2("envelope-bytes-in-block-changed", block.from);
          continue;
        }
        bearing.bytesPreserved++;
      }
    }

    const inBlock = report.inv2EditElsewhere.inBlock;
    const byArm = inBlock.byArm[block.reprojected === true ? "arm3" : "arm1/2"];
    if (at === null) inBlock.spliceUnresolved++;
    else {
      const expected = slice.slice(0, at) + EDIT_TEXT + slice.slice(at);
      if (middle === expected) {
        inBlock.exact++;
        byArm.exact++;
      } else {
        const category = classifyRoundTripDiff(expected, middle, nodeType) ?? "other";
        inBlock.rewritten++;
        bump(inBlock.rewrittenByCategory, category);
        bump(inBlock.rewrittenByPmType, nodeType);
        byArm.rewritten++;
        const written = outcomes[0] === undefined ? "none" : outcomes[0].kind === "spliced" ? "spliced" : `fallback(${outcomes[0].reason})`;
        bump(byArm.causes, `${written}:${category}`);
      }
    }
    report.inv2EditElsewhere.pass++;

    // Invariant 4. Sanity (reported, never asserted): a clean re-serialization
    // of the reloaded output copies its bytes.
    const reparse = parseMarkdownToPm(out, schema);
    const again = serializeDocument(reparse, reparse.doc);
    const sanity = report.inv4Stability.sanityReserialize;
    sanity.checked++;
    if (again === out) sanity.pass++;
    else sanity.fail++;
    // The measurement: the edited block's re-projection.
    const drift = report.inv4Stability.reprojection;
    drift.checked++;
    if (reparse.blocks.length !== blocks.length) drift.blockCountChanged++;
    else if (!reparse.blocks[index]!.editable) drift.becameIsland++;
    else if (reparse.doc.child(index).eq(edited.child(index))) drift.sameNode++;
    else if (reparse.doc.child(index).textContent === edited.child(index).textContent) drift.sameText++;
    else {
      drift.differentText++;
      // What the user typed is not what loads back. In a table, GFM trims a
      // cell's edge whitespace, so an edit ending in a space inside a cell
      // loses it: byte-stable, but not the text that was typed.
      const typed = edited.child(index);
      const loaded = reparse.doc.child(index);
      const cellsAgreeTrimmed = (): boolean => {
        const cells = (n: PMNode): string[] => {
          const out: string[] = [];
          n.descendants((d) => {
            if (d.type.name === "tableCell" || d.type.name === "tableHeaderCell") {
              out.push(d.textContent.trim());
              return false;
            }
            return true;
          });
          return out;
        };
        return cells(typed).join("|") === cells(loaded).join("|");
      };
      const category =
        typed.type.name === "table" && cellsAgreeTrimmed()
          ? "table-cell-edge-whitespace-trimmed"
          : (classifyRoundTripDiff(typed.textContent, loaded.textContent) ?? "other");
      bump(drift.differentTextCategories, category);
      failures.push({ inv: "4-reprojection", category, nodeType, offset: block.from });
    }
  }

  // Invariant 5: the span builder beside the projection (`parse` is the
  // projection of `source` itself; nothing here re-parses it).
  const inv5 = report.inv5Spans;
  inv5.docs++;
  let built: ReturnType<typeof buildPmWithSpans>;
  try {
    built = buildPmWithSpans(source, schema);
  } catch (error) {
    inv5.threw++;
    failures.push({ inv: "5-threw", category: error instanceof Error ? error.name : "unknown", nodeType: "doc", offset: 0 });
    return failures;
  }
  const agreement = compareTopLevel(doc, built.doc);
  inv5.blocks += doc.childCount;
  inv5.agree += agreement.agree;
  inv5.disagree += agreement.disagreements.length;
  if (agreement.disagreements.length > 0) inv5.docsWithDisagreement++;
  for (const { index, category } of agreement.disagreements) {
    bump(inv5.disagreementsByCategory, category);
    const block = blocks[index];
    failures.push({ inv: "5-disagree", category, nodeType: index < 0 ? "doc" : doc.child(index).type.name, offset: block?.from ?? 0 });
  }
  const violations = spanInvariantViolations(source, built, blocks);
  inv5.spanViolations += violations.length;
  if (violations.length > 0) inv5.docsWithSpanViolation++;
  for (const category of violations) {
    bump(inv5.spanViolationsByCategory, category);
    failures.push({ inv: "5-span", category, nodeType: "doc", offset: 0 });
  }

  // Invariant 6: progressive projection is lossless at every partial state
  // and converges on the full parse.
  const inv6 = report.inv6Progressive;
  inv6.docs++;
  // Its own schema: the projection memo already holds this source's full
  // parse for `schema`, and a progressive parse returns a memo hit as is.
  const progressive = parseMarkdownToPmProgressive(source, progressiveSchema, { eagerChars: 0 });
  const pendingIdx = progressive.blocks.flatMap((b, i) => (b.pending === true ? [i] : []));
  inv6.pendingBlocks += pendingIdx.length;
  // Deterministic scramble: odd positions first, then even, each reversed.
  const order = [...pendingIdx.filter((_, k) => k % 2 === 1).reverse(), ...pendingIdx.filter((_, k) => k % 2 === 0)];
  const half = Math.ceil(order.length / 2);
  const checkSerialize = (p: ParseResult, stage: string): void => {
    inv6.serializeChecks++;
    if (serializeDocument(p, p.doc) !== source) {
      inv6.serializeFail++;
      failures.push({ inv: "6", category: `serialize-${stage}`, nodeType: "doc", offset: 0 });
    }
  };
  checkSerialize(progressive, "start");
  const middle = hydrateParse(progressiveSchema, progressive, order.slice(0, half)).next;
  if (half > 0) checkSerialize(middle, "middle");
  const finished = hydrateParse(progressiveSchema, middle, order.slice(half)).next;
  if (pendingIdx.length > 0) checkSerialize(finished, "end");
  const sameBlocks = JSON.stringify(finished.blocks) === JSON.stringify(blocks);
  // Across the two schemas, compare by JSON (types, attrs, marks, text).
  if (JSON.stringify(finished.doc.toJSON()) === JSON.stringify(doc.toJSON()) && sameBlocks) inv6.fullMatch++;
  else {
    inv6.fullMismatch++;
    failures.push({ inv: "6", category: sameBlocks ? "doc-differs" : "ranges-differ", nodeType: "doc", offset: 0 });
  }

  return failures;
}

const HARD = new Set(["1", "2", "5-threw", "6"]);

function describeHard(failures: Failure[]): string {
  return failures
    .filter((f) => HARD.has(f.inv))
    .map((f) => `inv ${f.inv} ${f.category} (${f.nodeType}) at offset ${f.offset}`)
    .join("; ");
}

function printSummary(): void {
  const rate = (m: Record<string, PassFail>): string =>
    Object.entries(m)
      .sort((a, b) => b[1].pass + b[1].fail - (a[1].pass + a[1].fail))
      .map(([k, v]) => `${k} ${v.pass}/${v.pass + v.fail}`)
      .join(", ");
  const top = (m: Record<string, number>, n = 12): string =>
    Object.entries(m)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
  const r = report;
  // Written to the process stream: vitest does not echo a passing test's
  // console.log, and this summary is the run's whole point.
  process.stdout.write(
    [
      `[corpus] docs ${r.corpus.docsAttempted}/${r.corpus.docsFound}, read errors ${r.corpus.readErrors.length}, parse errors ${r.corpus.parseErrors.length}, docs with a hard failure ${r.corpus.docsWithHardFailure}, leading BOM ${r.corpus.docsWithLeadingBom}`,
      `[corpus] other files (not measured) ${top(r.corpus.otherFilesByExtension, 30) || "none"}; symlink cycles skipped ${r.corpus.symlinkCyclesSkipped}`,
      `[corpus] blocks ${r.blocks.total}: editable ${r.blocks.editable} (with text ${r.blocks.editableWithText}), islands ${r.blocks.islands}`,
      `[corpus] islands by reason: ${top(r.blocks.islandsByReason, 20)}`,
      `[corpus] islands total ${r.blocks.islands}; degraded islands by cause: ${top(r.blocks.islandsByCause) || "none"}; unsupported by construct: ${top(r.inv3Forced.unprobed.unsupportedByConstruct) || "none"}`,
      `[corpus] editable by arm: ${JSON.stringify(r.blocks.editableByArm)}`,
      `[inv1] no-op ${r.inv1NoOp.pass}/${r.inv1NoOp.pass + r.inv1NoOp.fail}`,
      `[inv2] edit-elsewhere ${r.inv2EditElsewhere.pass}/${r.inv2EditElsewhere.editsAttempted} (cap ${EDITS_PER_DOC}/doc) ${top(r.inv2EditElsewhere.categories)}`,
      `[inv2 in-block] exact ${r.inv2EditElsewhere.inBlock.exact}, rewritten ${r.inv2EditElsewhere.inBlock.rewritten}, splice unresolved ${r.inv2EditElsewhere.inBlock.spliceUnresolved} | ${top(r.inv2EditElsewhere.inBlock.rewrittenByCategory, 20)} | by type ${top(r.inv2EditElsewhere.inBlock.rewrittenByPmType)}`,
      ...(["arm1/2", "arm3"] as const).map((arm) => {
        const a = r.inv2EditElsewhere.inBlock.byArm[arm];
        return `[inv2 in-block ${arm}] exact ${a.exact}, rewritten ${a.rewritten} | ${top(a.causes, 20) || "none"}`;
      }),
      `[inv2 envelopes] ${JSON.stringify(r.inv2EditElsewhere.envelopeBearing)}`,
      `[inv2 splice] edits ${r.inv2Splice.edits}, spliced ${r.inv2Splice.spliced}, fallback ${r.inv2Splice.fallback} | ${top(r.inv2Splice.fallbackByReason, 20)}`,
      `[inv3 literal] ${rate(r.inv3Forced.literal.byPmType)} | ${top(r.inv3Forced.literal.categories)}`,
      `[inv3 unprobed] ${r.inv3Forced.unprobed.islandsAttempted} islands: ${rate(r.inv3Forced.unprobed.byPmType)} | ${top(r.inv3Forced.unprobed.categories)}`,
      `[inv3 unprobed unsupported] ${top(r.inv3Forced.unprobed.unsupportedByConstruct)}`,
      `[inv3 naive] ${rate(r.inv3Forced.naive.byKind)} | ${top(r.inv3Forced.naive.categories)}`,
      `[inv3 splice] ${r.inv3Splice.islands} islands edited: spliced ${r.inv3Splice.spliced}, fallback ${r.inv3Splice.fallback} | ${rate(r.inv3Splice.byPmType)} | ${top(r.inv3Splice.fallbackByReason, 20)}`,
      `[inv4] reprojection ${JSON.stringify(r.inv4Stability.reprojection)}`,
      `[inv4 sanity] re-serialize ${r.inv4Stability.sanityReserialize.pass}/${r.inv4Stability.sanityReserialize.checked} (not asserted)`,
      `[inv5 spans] docs ${r.inv5Spans.docs}, threw ${r.inv5Spans.threw}; blocks agree ${r.inv5Spans.agree}/${r.inv5Spans.blocks} (docs with a disagreement ${r.inv5Spans.docsWithDisagreement}) ${top(r.inv5Spans.disagreementsByCategory)}`,
      `[inv6 progressive] docs ${r.inv6Progressive.docs}, pending blocks ${r.inv6Progressive.pendingBlocks}; serialize ${r.inv6Progressive.serializeChecks - r.inv6Progressive.serializeFail}/${r.inv6Progressive.serializeChecks}; converged ${r.inv6Progressive.fullMatch}/${r.inv6Progressive.docs}`,
      `[inv5 span invariants] violations ${r.inv5Spans.spanViolations} in ${r.inv5Spans.docsWithSpanViolation} docs ${top(r.inv5Spans.spanViolationsByCategory)}`,
    ].join("\n") + "\n"
  );
}

describe.skipIf(!CORPUS_SET)("editor corpus round trip (DM_EDITOR_CORPUS)", () => {
  // Set but not a directory: one failing test, never a silent skip.
  it("DM_EDITOR_CORPUS names an existing directory", () => {
    if (!CORPUS_IS_DIR) {
      throw new Error(`DM_EDITOR_CORPUS=${CORPUS_DIR} is not an existing directory; unset it to skip the corpus measurement`);
    }
  });

  beforeAll(() => {
    // md-to-pm.ts warns once per degraded block in DEV; thousands of lines here.
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  for (const file of files) {
    const rel = path.relative(CORPUS_DIR, file);
    const known = KNOWN_BUGS[rel];
    const run = known === undefined ? it : it.fails;
    run(`${rel}${known === undefined ? "" : ` (known bug: ${known})`}`, () => {
      report.corpus.docsAttempted++;
      let source: string;
      try {
        source = decodeUtf8(file);
        if (source.charCodeAt(0) === 0xfeff) report.corpus.docsWithLeadingBom++;
      } catch (error) {
        report.corpus.readErrors.push(`${rel}: ${error instanceof Error ? error.name : "unknown"}`);
        expect(false, `${rel}: could not be read as UTF-8`).toBe(true);
        return;
      }
      let failures: Failure[];
      try {
        failures = runDocument(rel, source);
      } catch (error) {
        report.corpus.parseErrors.push(`${rel}: ${error instanceof Error ? error.name : "unknown"}`);
        expect(false, `${rel}: projection threw ${error instanceof Error ? error.name : "unknown"}`).toBe(true);
        return;
      }
      if (failures.length > 0) report.perFile.push({ file: rel, failures });
      const hard = describeHard(failures);
      if (hard !== "") report.corpus.docsWithHardFailure++;
      // A boolean, never a string comparison: a diff would print document text.
      expect(hard === "", `${rel}: ${hard}`).toBe(true);
    }, 120_000);
  }

  it.skipIf(!CORPUS_IS_DIR)("corpus totals: nothing vacuous, report written", () => {
    printSummary();
    if (REPORT_PATH !== "") writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    expect(report.corpus.docsFound).toBeGreaterThan(0);
    // Every markdown file the walk found was attempted (docsFound is the walk's own count).
    expect(report.corpus.docsAttempted).toBe(walk.markdown.length);
    expect(report.corpus.docsAttempted).toBe(report.corpus.docsFound);
    const bearing = report.inv2EditElsewhere.envelopeBearing;
    expect(bearing.bytesPreserved).toBe(bearing.bytesChecked);
    const inBlock = report.inv2EditElsewhere.inBlock;
    expect(inBlock.exact + inBlock.rewritten + inBlock.spliceUnresolved).toBe(report.inv2EditElsewhere.pass);
    expect(inBlock.byArm["arm1/2"].rewritten + inBlock.byArm.arm3.rewritten).toBe(inBlock.rewritten);
    expect(inBlock.byArm["arm1/2"].exact + inBlock.byArm.arm3.exact).toBe(inBlock.exact);
    // #1451 U2: every invariant-2 edit went through the splice path once.
    expect(report.inv2Splice.spliced + report.inv2Splice.fallback).toBe(report.inv2Splice.edits);
    expect(report.corpus.readErrors).toEqual([]);
    expect(report.corpus.parseErrors).toEqual([]);
    expect(report.blocks.total).toBeGreaterThan(0);
    expect(report.inv2EditElsewhere.editsAttempted).toBeGreaterThan(0);
    expect(report.inv3Forced.literal.blocksForcedDirty).toBe(report.blocks.editable);
    expect(report.blocks.editable + report.blocks.islands).toBe(report.blocks.total);
    // #1455: every editable block is filed under one arm, every degraded island under one cause.
    const arms = report.blocks.editableByArm;
    expect(arms.roundTrip + arms.legacyPinned + arms.reprojected + arms.notConverted).toBe(report.blocks.editable);
    const causes = Object.values(report.blocks.islandsByCause).reduce((a, b) => a + b, 0);
    expect(causes).toBe(report.inv3Forced.unprobed.islandsAttempted);
  });
});

// The classifier the report depends on, over synthetic strings (runs without a corpus).
describe("classifyRoundTripDiff", () => {
  const cases: Array<[string, string, string, string | null]> = [
    ["a *b*", "a *b*", "", null],
    ["a _b_", "a *b*", "", "emphasis-marker-changed"],
    ["a_b [x]", "a\\_b \\[x]", "", "escaping-added"],
    ["a \\# b", "a # b", "", "escaping-removed"],
    ["one\ntwo", "one two", "", "hard-wrap-joined"],
    ["* a\n* b", "- a\n- b", "", "list-marker-changed"],
    ["| a  | b |\n| -- | - |", "| a | b |\n| -- | - |", "table", "table-padding"],
    ["a  \nb", "a\nb", "", "trailing-whitespace"],
    ["a\r\nb", "a\nb", "", "line-ending-changed"],
    ["x <!--@draftmesh{\"id\":\"1\"}--> y", "x y", "", "marker-bytes-changed"],
    ["Title\n=====", "# Title", "heading", "heading-style-changed"],
    ["``a``", "`a`", "", "code-span-delimiter-changed"],
    ["- [ ] a\n- [x] b", "- a\n- b", "bulletList", "task-checkbox-dropped"],
    ["**[a](u)**", "[**a**](u)", "", "emphasis-placement-changed"],
    ["- a\n- b", "- a\n\n- b", "bulletList", "blank-lines-changed"],
    ["---", "***", "thematicBreak", "thematic-break-style-changed"],
    ["&#x1F600; a", "\u{1F600} a", "", "entity-encoding-changed"],
    ["* a_b\n  c", "- a\\_b c", "", "mixed:escaping+list-marker+rewrap"],
    ["abc", "xyz", "", "other"],
  ];
  for (const [source, output, nodeType, expected] of cases) {
    it(`${JSON.stringify(source)} -> ${JSON.stringify(output)} is ${String(expected)}`, () => {
      expect(classifyRoundTripDiff(source, output, nodeType)).toBe(expected);
    });
  }
});
