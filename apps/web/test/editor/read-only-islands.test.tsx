// @vitest-environment jsdom
//
// Read-only island coverage for pm-islands.ts: locked rendering, the
// preservation guard across sweeping destructive edits, and the deep-link
// callback. PmEditor is still a disconnected Phase 2a seam, so these tests
// drive it directly via `ref.current.editor`, mirroring
// pm-editor-scaffold.test.tsx's conventions.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount
// (same polyfills as pm-editor-scaffold.test.tsx).
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const FIXTURE = `---
title: Test Doc
owner: platform
---

Intro paragraph before the table.

| Col A | Col B |
| ----- | ----- |
| 1     | 2&copy;3 |

Paragraph between table and code.

 \`\`\`js
 const x = 1;
 \`\`\`

<div>
<script>alert(1)</script>
</div>

Trailing paragraph after everything.
`;

// Doc child order for FIXTURE (verified against parseMarkdownToPm):
// 0 Frontmatter (#1459: the read-only frontmatter atom, not an island) | 1 paragraph | 2 Table (opaque) | 3 paragraph |
// The table is an island because a cell holds an entity the serializer does
// not write (raw HTML in a cell is editable since #1456) (#1172 Unit 4, spec
// D7 and invariant 9: an ineligible table stays an island, with #1187's
// chrome); pm-table-editing.test.tsx covers tables that are editable.
// 4 FencedCode (opaque: its fence is indented one space, a shape #1458's
//   editable code blocks leave an island) | 5 HTMLBlock (opaque) | 6 paragraph (trailing)
const FRONTMATTER_INDEX = 0;
const INTRO_PARAGRAPH_INDEX = 1;
const TABLE_INDEX = 2;
const BETWEEN_PARAGRAPH_INDEX = 3;
const FENCED_CODE_INDEX = 4;
const HTML_BLOCK_INDEX = 5;
const TRAILING_PARAGRAPH_INDEX = 6;

/** Absolute PM position of the start of top-level child `index`. */
function posOfChild(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** A position one character into the first text run inside top-level block `index` (mirrors golden-roundtrip.test.ts's helper). */
function textEditPos(doc: PMNode, index: number): number {
  const start = posOfChild(doc, index);
  const blockNode = doc.child(index);
  const end = start + blockNode.nodeSize;
  let textPos: number | null = null;
  doc.nodesBetween(start, end, (node, pos) => {
    if (textPos !== null) return false;
    if (node.isText) {
      textPos = pos;
      return false;
    }
    return true;
  });
  if (textPos !== null) {
    const textNode = doc.nodeAt(textPos);
    const hasContent = Boolean(textNode?.isText && (textNode.text?.length ?? 0) > 0);
    return hasContent ? textPos + 1 : textPos;
  }
  return start + 1;
}

async function mountEditor(source: string): Promise<{ ref: React.RefObject<PmEditorHandle | null>; container: HTMLElement }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () => render(<PmEditor ref={ref} source={source} />));
  return { ref, container };
}

/** Multiset of opaqueBlock (kind, rawText) present in `doc`, in document order. */
function islandFingerprints(doc: PMNode): Array<{ kind: string; rawText: string }> {
  const out: Array<{ kind: string; rawText: string }> = [];
  doc.descendants((node) => {
    if (node.type.name === "opaqueBlock") {
      out.push({
        kind: typeof node.attrs["kind"] === "string" ? node.attrs["kind"] : "opaque",
        rawText: typeof node.attrs["rawText"] === "string" ? node.attrs["rawText"] : "",
      });
    }
  });
  return out;
}

/** Issue #1179: code islands (fenced or indented) say "code block"; every other kind keeps the generic notice. */
function expectedNotice(kind: string): string {
  return kind === "FencedCode" || kind === "CodeBlock"
    ? "Source-only code block. Edit this block in code view."
    : "Source-only content. Edit this block in code view.";
}

describe("read-only islands", () => {
  it("locked rendering: table/code render safely, HTML block stays inert text, frontmatter is no island", async () => {
    const { container } = await mountEditor(FIXTURE);

    const islands = container.querySelectorAll(".pm-island");
    expect(islands.length).toBe(3);

    for (const island of Array.from(islands)) {
      expect(island.getAttribute("contenteditable")).toBe("false");
      expect(island.getAttribute("data-kind")).toBeTruthy();
      expect(island.getAttribute("aria-label")).toContain("source-only");
      // Visible on the initial projection, before any click or keystroke.
      expect(island.firstElementChild?.classList.contains("pm-island-notice")).toBe(true);
      expect(island.firstElementChild?.textContent).toBe(expectedNotice(island.getAttribute("data-kind")!));
      const button = island.querySelector("button");
      expect(button).not.toBeNull();
      expect(button?.textContent).toBe("Edit in code view");
      // #772: the shared small secondary button style, not bare browser chrome.
      expect(button?.classList.contains("pm-island-edit-btn")).toBe(true);
      expect(button?.classList.contains("border-zinc-300")).toBe(true);
      expect(button?.classList.contains("text-xs")).toBe(true);
    }

    const tableIsland = container.querySelector('.pm-island[data-kind="Table"]');
    expect(tableIsland).not.toBeNull();
    expect(tableIsland?.querySelector("table")).not.toBeNull();

    const codeIsland = container.querySelector('.pm-island[data-kind="FencedCode"]');
    expect(codeIsland).not.toBeNull();

    // #1459: frontmatter is the frontmatter atom, drawn as nothing (as CM View
    // draws it), with no island chrome.
    expect(container.querySelector('.pm-island[data-kind="Frontmatter"]')).toBeNull();
    const frontmatter = container.querySelector("[data-frontmatter]") as HTMLElement | null;
    expect(frontmatter).not.toBeNull();
    expect(frontmatter?.style.display).toBe("none");
    expect(frontmatter?.textContent).toBe("");

    const htmlIsland = container.querySelector('.pm-island[data-kind="HTMLBlock"]');
    expect(htmlIsland).not.toBeNull();
    // No live HTML: the fixture's <script> tag must never become a real element.
    expect(htmlIsland?.querySelector("script")).toBeNull();
    expect(htmlIsland?.querySelector("pre")).not.toBeNull();
    expect(htmlIsland?.textContent).toContain("<script>alert(1)</script>");
  });

  it.each(["Table", "FencedCode", "CodeBlock", "Frontmatter", "HTMLBlock", "CommentBlock", "ATXHeading2", "LinkReference", "unknown"])(
    "labels %s islands source-only without changing their bytes or code-view route",
    async (kind) => {
      const rawText = "<!-- ordinary source bytes -->\n";
      const calls: Array<[number, string, string]> = [];
      const ref = createRef<PmEditorHandle>();
      const { container } = await act(async () => render(
        <PmEditor ref={ref} source="placeholder" onEditInCodeView={(...args) => calls.push(args)} />
      ));
      const editor = ref.current!.editor!;
      const node = editor.schema.nodes["opaqueBlock"]!.createChecked({ kind, rawText, sourceFrom: 17 });
      const doc = editor.schema.nodes["doc"]!.createChecked(null, [node]);
      act(() => { editor.commands.setContent(doc.toJSON()); });

      const island = container.querySelector(".pm-island")!;
      expect(island.getAttribute("contenteditable")).toBe("false");
      expect(island.getAttribute("aria-label")).toContain("source-only");
      expect(island.querySelector(".pm-island-notice")?.textContent).toBe(expectedNotice(kind));
      expect(serializeBlockNode(editor.state.doc.firstChild!)).toBe(rawText);
      act(() => { fireEvent.click(island.querySelector("button")!); });
      expect(calls).toEqual([[17, kind, rawText]]);
    }
  );

  it("issue #1179: an indented code block island renders as pre > code, with the code notice", async () => {
    // #1458: an indented block is editable unless its lines mix prefixes
    // (four spaces here, a tab on the second line): that one stays an island.
    const source = "## Install\n\n    pnpm install\n\tpnpm build\n    ./bin/mesh-runner --config runner.toml\n";
    const { container } = await mountEditor(source);

    const island = container.querySelector('.pm-island[data-kind="CodeBlock"]');
    expect(island).not.toBeNull();
    expect(island?.querySelector(".pm-island-notice")?.textContent).toBe(
      "Source-only code block. Edit this block in code view."
    );
    const code = island?.querySelector(".pm-island-content pre code");
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain("pnpm install\npnpm build\n./bin/mesh-runner --config runner.toml");
    const glued = Array.from(island?.querySelectorAll("p") ?? []).filter(
      (p) => !p.classList.contains("pm-island-notice") && (p.textContent ?? "").includes("pnpm install")
    );
    expect(glued).toEqual([]);
  });

  it("typing into an island does nothing", async () => {
    const { ref } = await mountEditor(FIXTURE);
    const editor = ref.current!.editor!;
    const docBefore = editor.state.doc;
    const tablePos = posOfChild(docBefore, TABLE_INDEX);
    const tableNode = docBefore.child(TABLE_INDEX);
    const schema = buildPmSchema();
    const tableVerbatim = FIXTURE.slice(
      parseMarkdownToPm(FIXTURE, schema).blocks[TABLE_INDEX]!.from,
      parseMarkdownToPm(FIXTURE, schema).blocks[TABLE_INDEX]!.to
    );

    // opaqueBlock is a leaf atom (nodeSize 1 — no interior position exists at
    // all for it), so "typing into it" is a targeted replace of its own
    // [from, to) span: the same operation ProseMirror performs by default
    // when a character is typed while the atom holds a NodeSelection.
    let result: boolean | undefined;
    act(() => {
      result = editor.commands.insertContentAt(
        { from: tablePos, to: tablePos + tableNode.nodeSize },
        "x"
      );
    });

    if (result === false) {
      expect(editor.state.doc.eq(docBefore)).toBe(true);
      expect(ref.current!.serialize()).toBe(FIXTURE);
    } else {
      // The command may report success (it replaced the range with a new
      // paragraph), but the preservation guard must have put the table
      // straight back in the same dispatch — the island itself is never
      // actually lost, and its bytes remain verbatim in the output.
      expect(islandFingerprints(editor.state.doc).some((f) => f.kind === "Table")).toBe(true);
      expect(ref.current!.serialize()).toContain(tableVerbatim);
    }
  });

  it("deep link: clicking the table island's button reports (tableBlock.from, \"Table\", rawText)", async () => {
    const calls: Array<[number, string, string]> = [];
    const ref = createRef<PmEditorHandle>();
    const { container } = await act(async () =>
      render(
        <PmEditor
          ref={ref}
          source={FIXTURE}
          onEditInCodeView={(sourceFrom, kind, rawText) => calls.push([sourceFrom, kind, rawText])}
        />
      )
    );

    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(FIXTURE, schema);
    const tableBlock = parse.blocks[TABLE_INDEX]!;
    expect(tableBlock.kind).toBe("Table");
    const tableRawText = FIXTURE.slice(tableBlock.from, tableBlock.to);

    const tableIsland = container.querySelector('.pm-island[data-kind="Table"]');
    const button = tableIsland?.querySelector("button");
    expect(button).not.toBeNull();

    act(() => {
      fireEvent.click(button!);
    });

    expect(calls).toEqual([[tableBlock.from, "Table", tableRawText]]);
  });

  it("#1187: a viewer who can't save in code view gets the reason instead of the button, and it follows the grant live", async () => {
    const { container, rerender } = await act(async () =>
      render(<PmEditor source={FIXTURE} codeViewEditable={false} />)
    );
    const table = container.querySelector('.pm-island[data-kind="Table"]') as HTMLElement;
    const code = container.querySelector('.pm-island[data-kind="FencedCode"]') as HTMLElement;
    expect(table.querySelector("button")).toBeNull();
    expect(table.querySelector(".pm-island-notice")?.textContent).toBe(
      "Select text in a cell to suggest a change to it, or comment on the table."
    );
    expect(table.getAttribute("aria-label")).toBe("Table — source-only");
    expect(code.querySelector(".pm-island-notice")?.textContent).toBe(
      "This code block is written in a way DraftMesh can't rewrite exactly, so it can't be redlined here. Comment on the code, or ask an editor to change it."
    );

    // The grant resolves to edit after mount: the same NodeView offers the button.
    await act(async () => {
      rerender(<PmEditor source={FIXTURE} codeViewEditable={true} />);
    });
    expect(table.querySelector("button")?.textContent).toBe("Edit in code view");
    expect(table.querySelector(".pm-island-notice")?.textContent).toBe(
      "Source-only content. Edit this block in code view."
    );
    expect(table.getAttribute("aria-label")).toBe("Table — source-only; edit in code view");
  });

  it("adjacent prose is editable and islands stay byte-verbatim", async () => {
    const { ref } = await mountEditor(FIXTURE);
    const editor = ref.current!.editor!;

    const beforePos = textEditPos(editor.state.doc, INTRO_PARAGRAPH_INDEX);
    act(() => {
      editor.commands.insertContentAt(beforePos, "BEFORE-EDIT ");
    });
    const afterPos = textEditPos(editor.state.doc, BETWEEN_PARAGRAPH_INDEX);
    act(() => {
      editor.commands.insertContentAt(afterPos, "AFTER-EDIT ");
    });

    const output = ref.current!.serialize();
    expect(output).toContain("BEFORE-EDIT");
    expect(output).toContain("AFTER-EDIT");

    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(FIXTURE, schema);
    for (const index of [FRONTMATTER_INDEX, TABLE_INDEX, FENCED_CODE_INDEX, HTML_BLOCK_INDEX]) {
      const block = parse.blocks[index]!;
      const verbatim = FIXTURE.slice(block.from, block.to);
      expect(output).toContain(verbatim);
    }
  });

  it("cross-boundary selection delete preserves the table island", async () => {
    const { ref } = await mountEditor(FIXTURE);
    const editor = ref.current!.editor!;

    const from = textEditPos(editor.state.doc, INTRO_PARAGRAPH_INDEX);
    const to = textEditPos(editor.state.doc, BETWEEN_PARAGRAPH_INDEX);

    act(() => {
      editor.commands.setTextSelection({ from, to });
      editor.commands.deleteSelection();
    });

    const fingerprints = islandFingerprints(editor.state.doc);
    expect(fingerprints.some((f) => f.kind === "Table")).toBe(true);

    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(FIXTURE, schema);
    const tableBlock = parse.blocks[TABLE_INDEX]!;
    const tableVerbatim = FIXTURE.slice(tableBlock.from, tableBlock.to);
    expect(ref.current!.serialize()).toContain(tableVerbatim);
  });

  it("Select-All + Delete preserves every island (locked decision: preserved, not blocked)", async () => {
    const { ref } = await mountEditor(FIXTURE);
    const editor = ref.current!.editor!;

    expect(() => {
      act(() => {
        editor.commands.selectAll();
        editor.commands.deleteSelection();
      });
    }).not.toThrow();

    const fingerprints = islandFingerprints(editor.state.doc);
    expect(fingerprints.map((f) => f.kind)).toEqual(["Table", "FencedCode", "HTMLBlock"]);
    // #1459: the frontmatter atom survives too, still the first child.
    expect(editor.state.doc.firstChild?.type.name).toBe("frontmatter");

    const output = ref.current!.serialize();
    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(FIXTURE, schema);
    for (const index of [FRONTMATTER_INDEX, TABLE_INDEX, FENCED_CODE_INDEX, HTML_BLOCK_INDEX]) {
      const block = parse.blocks[index]!;
      expect(output).toContain(FIXTURE.slice(block.from, block.to));
    }
  });

  it("boundary Backspace/Delete at the table's edges preserves it", async () => {
    const { ref } = await mountEditor(FIXTURE);
    const editor = ref.current!.editor!;

    // Cursor at the very start of the paragraph right after the table; joinBackward is the Backspace-at-start-of-block equivalent.
    const afterTableParaStart = posOfChild(editor.state.doc, BETWEEN_PARAGRAPH_INDEX) + 1;
    act(() => {
      editor.commands.setTextSelection(afterTableParaStart);
      editor.commands.joinBackward();
    });
    expect(islandFingerprints(editor.state.doc).some((f) => f.kind === "Table")).toBe(true);

    // Cursor at the very end of the paragraph right before the table; joinForward is the Delete-at-end-of-block equivalent.
    const introPara = editor.state.doc.child(INTRO_PARAGRAPH_INDEX);
    const introParaEnd = posOfChild(editor.state.doc, INTRO_PARAGRAPH_INDEX) + introPara.nodeSize - 1;
    act(() => {
      editor.commands.setTextSelection(introParaEnd);
      editor.commands.joinForward();
    });
    expect(islandFingerprints(editor.state.doc).some((f) => f.kind === "Table")).toBe(true);
  });

  it("duplicate islands: two identical tables both survive Select-All + Delete", async () => {
    const duplicateSource = `Intro.

| A | B |
| - | - |
| 1 | 2&copy;3 |

Between.

| A | B |
| - | - |
| 1 | 2&copy;3 |

Trailing.
`;
    const { ref } = await mountEditor(duplicateSource);
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.selectAll();
      editor.commands.deleteSelection();
    });

    const fingerprints = islandFingerprints(editor.state.doc);
    const tableFingerprints = fingerprints.filter((f) => f.kind === "Table");
    expect(tableFingerprints.length).toBe(2);
    expect(tableFingerprints[0]).toEqual(tableFingerprints[1]);
  });

  it("#1172 Unit 4 (invariant 9): a table that can't be written back stays an island with #1187's chrome; one that can is a table", async () => {
    const ragged = "| A | B |\n| - | - |\n| 1 |\n\n| C | D |\n| - | - |\n| 3 | 4 |\n";
    const { container } = await mountEditor(ragged);
    const islands = container.querySelectorAll('.pm-island[data-kind="Table"]');
    expect(islands).toHaveLength(1);
    const island = islands[0] as HTMLElement;
    expect(island.getAttribute("contenteditable")).toBe("false");
    expect(island.querySelector(".pm-island-notice")?.textContent).toBe("Source-only content. Edit this block in code view.");
    expect(island.querySelector("button")?.textContent).toBe("Edit in code view");
    expect(island.textContent).toContain("1");
    // The second, rectangular table is an editable one.
    expect(container.querySelectorAll("table[data-dm-table]")).toHaveLength(1);
  });

  it("#1172 Unit 4 (invariant 9): a table node never takes the pre-#760 legacy serializer pin", () => {
    const schema = buildPmSchema();
    for (const name of ["table", "tableRow", "tableHeaderCell", "tableCell"]) {
      expect(Object.keys(schema.nodes[name]!.spec.attrs ?? {})).not.toContain("mdLegacySerialization");
    }
  });

  it("missing-range defensive case: an opaqueBlock without sourceFrom still renders locked", async () => {
    const { ref, container } = await mountEditor("placeholder");
    const editor = ref.current!.editor!;
    const { schema } = editor;

    const bareIsland = schema.nodes["opaqueBlock"]!.createChecked({
      kind: "Table",
      rawText: "| a |\n| - |\n| 1 |",
      // sourceFrom intentionally omitted — defaults to 0.
    });
    const paragraph = schema.nodes["paragraph"]!.createChecked(null, []);
    const doc = schema.nodes["doc"]!.createChecked(null, [bareIsland, paragraph]);

    expect(() => {
      act(() => {
        editor.commands.setContent(doc.toJSON());
      });
    }).not.toThrow();

    const island = container.querySelector('.pm-island[data-kind="Table"]');
    expect(island).not.toBeNull();
    expect(island?.getAttribute("contenteditable")).toBe("false");
    expect(island?.querySelector("button")).not.toBeNull();
  });

  it("swapping the source prop does not resurrect the old island (guard bypass), and the guard still protects the new one", async () => {
    const SOURCE_A = `Intro A.

| Alpha | Beta |
| ----- | ---- |
| 1     | 2&copy;3 |

Trailing A.
`;
    const SOURCE_B = `Intro B.

| Gamma | Delta |
| ----- | ----- |
| 9     | 8&copy;7 |

Trailing B.
`;

    const ref = createRef<PmEditorHandle>();
    await act(async () => render(<PmEditor ref={ref} source={SOURCE_A} />));
    const editor = ref.current!.editor!;
    expect(islandFingerprints(editor.state.doc).some((f) => f.rawText.includes("Alpha"))).toBe(
      true
    );

    await act(async () => {
      ref.current!.adopt(SOURCE_B);
    });

    // Programmatic whole-doc replacement: table A must be GONE, not
    // resurrected alongside table B by the preservation guard.
    const fingerprintsAfterSwap = islandFingerprints(editor.state.doc);
    expect(fingerprintsAfterSwap.length).toBe(1);
    expect(fingerprintsAfterSwap[0]!.kind).toBe("Table");
    expect(fingerprintsAfterSwap[0]!.rawText).toContain("Gamma");
    expect(fingerprintsAfterSwap[0]!.rawText).not.toContain("Alpha");
    expect(ref.current!.serialize()).toBe(SOURCE_B);

    // The guard itself is still armed for genuine user edits made AFTER the
    // swap — Select-All + Delete on the NEW content must still preserve
    // table B.
    act(() => {
      editor.commands.selectAll();
      editor.commands.deleteSelection();
    });
    const fingerprintsAfterDelete = islandFingerprints(editor.state.doc);
    expect(fingerprintsAfterDelete.length).toBe(1);
    expect(fingerprintsAfterDelete[0]!.rawText).toContain("Gamma");
  });
});
