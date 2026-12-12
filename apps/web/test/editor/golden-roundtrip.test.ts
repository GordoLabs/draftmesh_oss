// Golden round-trip corpus: the epic's acceptance GATE. Every fixture under
// ./golden-corpus/ must satisfy two invariants:
//
//   1. No-op round trip: parsing then serializing with ZERO edits reproduces
//      the source byte-for-byte.
//   2. Edit-elsewhere byte fidelity: editing exactly one editable block never
//      changes a single byte of any OTHER top-level block or the gaps/
//      leading/trailing bytes around it.
//
// The corpus is read from disk at test-collection time (fs.readdirSync), so
// dropping a new *.md file into golden-corpus/ is automatically covered with
// zero changes to this harness.
//
// The `inv3-*.md` fixtures are synthetic minimal repros, one per category of
// block the real-corpus measurement (corpus-roundtrip.test.ts, #1407 Phase 3)
// found the projection cannot re-serialize losslessly. Before #1455 each such
// block was an island. Since #1455 (md-to-pm.ts `acceptConverted`, arm 3) a
// block whose serializer bytes re-project to the same node is editable (the
// escaping, blank-line, list-indent, list-marker, entity, line-split,
// trailing-whitespace and `other` repros); the hard-wrap repro (its serializer
// bytes read back differently), the emphasis-placement repro (its serializer
// bytes nest strong and link the other way: a different mdast), the
// task-checkbox repro (until #1457) and the `unsupported-*` repros stay
// islands, except the autolink-literal, strikethrough, code-span-padding and
// inline-HTML repros, editable since #1456. All of them hold
// invariants 1 and 2 here like any fixture; the test below pins which is which.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { editBlock as editBlockIn, hasTextDescendant } from "./roundtrip-helpers";

const CORPUS_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "golden-corpus");

const fixtureNames = readdirSync(CORPUS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();

const schema = buildPmSchema();

/** Apply a realistic "EDIT-MARKER " insertion at `index` and return the new doc (helpers shared with corpus-roundtrip). */
const editBlock = (doc: Parameters<typeof editBlockIn>[1], index: number) => editBlockIn(schema, doc, index);

/**
 * Assert that editing `editedIndex` left every other block, and the source's
 * gaps/leading/trailing bytes around the edited block, byte-identical.
 */
function assertOnlyOneBlockChanged(
  source: string,
  blocks: { from: number; to: number }[],
  editedIndex: number,
  output: string
): void {
  const edited = blocks[editedIndex]!;
  const before = source.slice(0, edited.from);
  const after = source.slice(edited.to);

  expect(output.startsWith(before)).toBe(true);
  expect(output.endsWith(after)).toBe(true);
  const middle = output.slice(before.length, output.length - after.length);
  expect(middle).toContain("EDIT-MARKER");

  for (let j = 0; j < blocks.length; j++) {
    if (j === editedIndex) continue;
    const slice = source.slice(blocks[j]!.from, blocks[j]!.to);
    expect(output.includes(slice)).toBe(true);
  }
}

describe("golden round-trip corpus", () => {
  it("corpus contains every design-mandated fixture category", () => {
    // Guard against someone deleting a fixture that exercises a specific
    // category this gate is meant to cover.
    expect(fixtureNames).toContain("markers-inline.md");
    expect(fixtureNames).toContain("table.md");
    // #1172 Unit 4: pretty, ragged, pipe-less, indented and CRLF tables, and
    // a marker line right after a table.
    expect(fixtureNames).toContain("tables.md");
    expect(fixtureNames).toContain("tables-crlf.md");
    expect(fixtureNames).toContain("frontmatter.md");
    expect(fixtureNames).toContain("combined-real.md");
    // Issue #760: hard-wrapped prose, rules, label underscores, nested marks.
    expect(fixtureNames).toContain("source-fidelity.md");
    const hasWhitespaceOrLineEndingEdge =
      fixtureNames.includes("trailing-whitespace.md") ||
      fixtureNames.includes("mixed-line-endings.md");
    expect(hasWhitespaceOrLineEndingEdge).toBe(true);
  });

  it("#1455: each inv3 repro block is editable (re-projection accepted) or an island, as the new rule says", () => {
    // The measured block of each repro: index 1, except the trailing-whitespace
    // repro, whose heading is the block.
    const expected: Record<string, boolean> = {
      "inv3-blank-lines-changed.md": true,
      // #1455 fix round (the mdast fingerprint): `**[a](u)**` is written
      // `[**a**](u)`, the same PM node but a strong-in-link nesting another
      // renderer reads differently, so arm 3 refuses it.
      "inv3-emphasis-placement-changed.md": false,
      "inv3-entity-encoding-changed.md": true,
      "inv3-escaping-added.md": true,
      "inv3-escaping-removed.md": true,
      "inv3-hard-wrap-joined.md": false,
      "inv3-line-split-added.md": true,
      // A lazy continuation line: the serializer indents it, so this stays
      // arm 3 (the item's own geometry is arm 1 since #1457).
      "inv3-list-indent-changed.md": true,
      "inv3-list-marker-changed.md": true,
      "inv3-other.md": true,
      // #1457: a task item's checkbox is on the model now (arm 1).
      "inv3-task-checkbox-dropped.md": true,
      "inv3-trailing-whitespace.md": true,
      // #1456: an autolink literal is a link mark with `mdAutolink: "literal"`.
      "inv3-unsupported-autolink-literal.md": true,
      // #1457: a fenced code block in a list item is the read-only listCodeBlock atom.
      "inv3-unsupported-code-in-list.md": true,
      // #1456: a code span remembers its backtick run and padding.
      "inv3-unsupported-code-span-padding.md": true,
      // #1456: inline HTML is the `htmlInline` atom.
      "inv3-unsupported-inline-html.md": true,
      "inv3-unsupported-quote-in-list.md": true,
      // #1456: GFM strikethrough is the `strike` mark.
      "inv3-unsupported-strikethrough.md": true,
      "inv3-unsupported-table-in-list.md": true,
      "inv3-unsupported-table-layout.md": false,
    };
    expect(fixtureNames.filter((name) => name.startsWith("inv3-"))).toEqual(Object.keys(expected).sort());
    for (const [name, editable] of Object.entries(expected)) {
      const source = readFileSync(path.join(CORPUS_DIR, name), "utf8");
      const parse = parseMarkdownToPm(source, schema);
      const index = name === "inv3-trailing-whitespace.md" ? 0 : 1;
      expect(parse.blocks[index]!.editable, name).toBe(editable);
      // #1457: a task list, and a quote, table or code block in a list item,
      // are accepted by arm 1 (the serializer reproduces the bytes), never
      // only by arm 3's meaning check or the #760 pin.
      if (
        name === "inv3-task-checkbox-dropped.md" ||
        name === "inv3-unsupported-code-in-list.md" ||
        name === "inv3-unsupported-quote-in-list.md" ||
        name === "inv3-unsupported-table-in-list.md"
      ) {
        expect(parse.blocks[index]!.reprojected, name).toBeUndefined();
        expect(parse.doc.child(index).attrs["mdLegacySerialization"], name).toBe(false);
      }
      if (!editable) expect(parse.doc.child(index).attrs["rawText"], name).toBe(source.slice(parse.blocks[index]!.from, parse.blocks[index]!.to));
    }
  });

  for (const fixtureName of fixtureNames) {
    describe(fixtureName, () => {
      const filePath = path.join(CORPUS_DIR, fixtureName);
      const source = readFileSync(filePath, "utf8");

      it(`no-op round trip is byte-identical for ${fixtureName}`, () => {
        const parse = parseMarkdownToPm(source, schema);
        const output = serializeDocument(parse, parse.doc);
        expect(output).toBe(source);
      });

      const parseForEditable = parseMarkdownToPm(source, schema);
      const editableIndices = parseForEditable.blocks
        .map((b, i) => (b.editable && hasTextDescendant(parseForEditable.doc, i) ? i : -1))
        .filter((i) => i >= 0);

      if (editableIndices.length === 0) {
        it.skip(`edit-elsewhere byte fidelity for ${fixtureName} (reason: no editable block in this fixture)`, () => {
          // Intentionally empty — see reason in the test title.
        });
      } else {
        const firstEditable = editableIndices[0]!;
        const lastEditable = editableIndices[editableIndices.length - 1]!;

        it(`editing the FIRST editable block leaves every other block byte-identical (${fixtureName})`, () => {
          const parse = parseMarkdownToPm(source, schema);
          const editedDoc = editBlock(parse.doc, firstEditable);
          const output = serializeDocument(parse, editedDoc);
          assertOnlyOneBlockChanged(source, parse.blocks, firstEditable, output);
        });

        // #1172 Unit 4 (invariant 8): editing a cell of any editable table
        // leaves every other block byte-identical too.
        for (const tableIndex of editableIndices.filter((i) => parseForEditable.doc.child(i).type.name === "table")) {
          it(`editing a cell of the table at block ${tableIndex} leaves every other block byte-identical (${fixtureName})`, () => {
            const parse = parseMarkdownToPm(source, schema);
            const editedDoc = editBlock(parse.doc, tableIndex);
            const output = serializeDocument(parse, editedDoc);
            assertOnlyOneBlockChanged(source, parse.blocks, tableIndex, output);
          });
        }

        if (lastEditable !== firstEditable) {
          it(`editing the LAST editable block leaves every other block byte-identical (${fixtureName})`, () => {
            const parse = parseMarkdownToPm(source, schema);
            const editedDoc = editBlock(parse.doc, lastEditable);
            const output = serializeDocument(parse, editedDoc);
            assertOnlyOneBlockChanged(source, parse.blocks, lastEditable, output);
          });
        }
      }
    });
  }
});
