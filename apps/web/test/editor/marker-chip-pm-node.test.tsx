// @vitest-environment jsdom
//
// STORY-006 part 2 coverage: the markerChip NodeView (pm-marker-chips.ts) and
// the deletable-but-orphans-the-marker serialization contract
// (pm-serialize.ts). Mirrors read-only-islands.test.tsx / pm-editor-scaffold
// test.tsx's jsdom setup and PmEditor-via-ref conventions.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Annotation } from "@draftmesh/contracts";
import { parseMarkers } from "@draftmesh/contracts";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount
// (same polyfills as pm-editor-scaffold.test.tsx / read-only-islands.test.tsx).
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

const MARKER_ID = "c-1";

/** A genuine `@draftmesh` marker comment, same envelope shape as the golden corpus fixture. */
function markerComment(
  id: string,
  options: { author?: string | null; type?: string; principalKind?: string } = {}
): string {
  const { author = "maya", type = "comment", principalKind } = options;
  const fields: string[] = [`"type":"${type}"`, `"id":"${id}"`, `"author":${author === null ? "null" : `"${author}"`}`];
  if (principalKind !== undefined) fields.push(`"principalKind":"${principalKind}"`);
  fields.push(`"payload":{"text":"note"}`);
  return `<!--@draftmesh{${fields.join(",")}}-->`;
}

// Paragraph 0: "Before " (7 chars) + chip (atom, size 1) + " after." (7 chars).
// Paragraph 1: plain prose, no markers.
const CHIP_MARKER = markerComment(MARKER_ID);
const FIXTURE = `Before ${CHIP_MARKER} after.\n\nSecond paragraph plain text.\n`;

async function mountEditor(props: {
  source?: string;
  onMarkerClick?: (markerId: string) => void;
  annotations?: Annotation[];
}): Promise<{ ref: React.RefObject<PmEditorHandle | null>; container: HTMLElement }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () =>
    render(
      <PmEditor
        ref={ref}
        source={props.source ?? FIXTURE}
        onMarkerClick={props.onMarkerClick}
        annotations={props.annotations}
      />
    )
  );
  return { ref, container };
}

/** Absolute PM position of the start of top-level child `index`. */
function posOfChild(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** Position of the sole markerChip node in `doc`, or null if none. */
function findChipPos(doc: PMNode): number | null {
  let found: number | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name === "markerChip") {
      found = pos;
      return false;
    }
    return true;
  });
  return found;
}

/** Count of markerChip nodes anywhere in `doc`. */
function countChips(doc: PMNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type.name === "markerChip") count += 1;
  });
  return count;
}

function baseAnnotation(overrides: Partial<Annotation> = {}): Annotation {
  return {
    type: "comment",
    id: MARKER_ID,
    author: "maya",
    status: "open",
    replies: [],
    payload: { text: "note" },
    spliceByteOffset: 0,
    ...overrides,
  };
}

describe("markerChip NodeView", () => {
  it("(a) renders exactly one chip with correct marker id and aria-label", async () => {
    const { container } = await mountEditor({});

    const chips = container.querySelectorAll(".dm-marker-chip");
    expect(chips.length).toBe(1);

    const chip = chips[0]!;
    expect(chip.getAttribute("data-marker-id")).toBe(MARKER_ID);
    expect(chip.getAttribute("aria-label")).toBe("Comment by maya");
  });

  it("(b) atomicity: deleting the chip's own range removes it as one unit, no partial marker bytes survive as text", async () => {
    const { ref } = await mountEditor({});
    const editor = ref.current!.editor!;

    const chipPos = findChipPos(editor.state.doc)!;
    expect(chipPos).not.toBeNull();
    const chipNode = editor.state.doc.nodeAt(chipPos)!;
    expect(chipNode.type.name).toBe("markerChip");
    expect(chipNode.nodeSize).toBe(1); // atom leaf: exactly one unit

    expect(countChips(editor.state.doc)).toBe(1);
    act(() => {
      editor.commands.deleteRange({ from: chipPos, to: chipPos + chipNode.nodeSize });
    });

    // The chip is removed as a single atomic unit — one whole node gone, not
    // a partial byte-level erosion of it.
    expect(countChips(editor.state.doc)).toBe(0);
    expect(findChipPos(editor.state.doc)).toBeNull();

    // No fragment of the marker's raw bytes leaked into surrounding text.
    editor.state.doc.descendants((node) => {
      if (node.isText) {
        expect(node.text ?? "").not.toContain("@draftmesh");
      }
    });
  });

  it("(c) deletion option (b): a selection spanning prose + the chip removes the chip from the PM doc, but its bytes and marker record survive in the serialized output", async () => {
    const { ref } = await mountEditor({});
    const editor = ref.current!.editor!;

    const chipPos = findChipPos(editor.state.doc)!;
    // Selection: from just after "B" (pos 2) through just past the chip
    // (chipPos + 1) — removes "efore " and the chip, leaving "B" + " after.".
    act(() => {
      editor.commands.setTextSelection({ from: 2, to: chipPos + 1 });
      editor.commands.deleteSelection();
    });

    expect(findChipPos(editor.state.doc)).toBeNull();
    expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n")).not.toContain("efore");

    const output = ref.current!.serialize();
    expect(output).toContain(CHIP_MARKER);
    expect(output).not.toContain("efore");

    const reparsed = parseMarkers(output!);
    expect(reparsed.annotations.some((a) => a.id === MARKER_ID)).toBe(true);
  });

  it("(d) type-over variant: replacing the spanning selection with typed text still preserves the marker bytes and record", async () => {
    const { ref } = await mountEditor({});
    const editor = ref.current!.editor!;

    const chipPos = findChipPos(editor.state.doc)!;
    act(() => {
      editor.commands.insertContentAt({ from: 2, to: chipPos + 1 }, "X");
    });

    expect(findChipPos(editor.state.doc)).toBeNull();
    expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n")).toContain("BX after.");

    const output = ref.current!.serialize();
    expect(output).toContain(CHIP_MARKER);

    const reparsed = parseMarkers(output!);
    expect(reparsed.annotations.some((a) => a.id === MARKER_ID)).toBe(true);
  });

  it("(e) orphaned rendering: an annotation with orphaned:true adds the orphaned class/attribute, chip still renders", async () => {
    const { container } = await mountEditor({
      annotations: [baseAnnotation({ orphaned: true })],
    });

    const chip = container.querySelector(".dm-marker-chip")!;
    expect(chip).not.toBeNull();
    expect(chip.classList.contains("dm-marker-chip-orphaned")).toBe(true);
    expect(chip.getAttribute("data-orphaned")).toBe("");
  });

  it("(f) payloadInvalid rendering: chip still renders, degraded-but-visible", async () => {
    const { container } = await mountEditor({
      annotations: [baseAnnotation({ payloadInvalid: true })],
    });

    const chip = container.querySelector(".dm-marker-chip")!;
    expect(chip).not.toBeNull();
    expect(chip.getAttribute("data-payload-invalid")).toBe("");
  });

  it("(g) click: fires onMarkerClick with the marker id", async () => {
    const calls: string[] = [];
    const { container } = await mountEditor({
      onMarkerClick: (markerId) => calls.push(markerId),
    });

    const chip = container.querySelector(".dm-marker-chip")!;
    act(() => {
      fireEvent.click(chip);
    });

    expect(calls).toEqual([MARKER_ID]);
  });

  it("(h) agent parity: a marker authored by an agent renders through the same NodeView/class", async () => {
    const agentMarker = markerComment("c-agent", { author: "review-bot", principalKind: "agent" });
    const source = `Before ${agentMarker} after.\n\nSecond paragraph plain text.\n`;
    const { container } = await mountEditor({ source });

    const chips = container.querySelectorAll(".dm-marker-chip");
    expect(chips.length).toBe(1);
    expect(chips[0]!.getAttribute("data-marker-id")).toBe("c-agent");
  });

  it("(j) question-markers D5: a question chip carries ❓ and data-marker-type=question; a comment keeps 💬", async () => {
    const q = `<!--@draftmesh{"type":"question","id":"q-1","author":"maya","payload":{"prompt":"Which region?"}}-->`;
    const c = markerComment("c-2");
    const { container } = await mountEditor({ source: `Ask ${q} here.\n\nNote ${c} there.\n` });

    const chips = Array.from(container.querySelectorAll<HTMLElement>(".dm-marker-chip"));
    expect(chips.length).toBe(2);
    const byId = new Map(chips.map((chip) => [chip.getAttribute("data-marker-id"), chip]));

    const question = byId.get("q-1")!;
    expect(question.getAttribute("data-marker-type")).toBe("question");
    expect(question.textContent).toBe("❓");
    expect(question.getAttribute("aria-label")).toBe("Question by maya");

    const comment = byId.get("c-2")!;
    expect(comment.getAttribute("data-marker-type")).toBe("comment");
    expect(comment.textContent).toBe("💬");
  });

  it("(i) prose-edit-around: inserting text before the chip leaves marker bytes byte-identical and positioned after the inserted text", async () => {
    const { ref } = await mountEditor({});
    const editor = ref.current!.editor!;

    const paragraphStart = posOfChild(editor.state.doc, 0) + 1;
    act(() => {
      editor.commands.insertContentAt(paragraphStart, "PREFIX ");
    });

    const output = ref.current!.serialize();
    expect(output).toContain(CHIP_MARKER);
    expect(output!.indexOf(CHIP_MARKER)).toBeGreaterThan(output!.indexOf("PREFIX"));
  });
});

describe("markerChip NodeView (headless schema smoke)", () => {
  it("buildPmSchema/parseMarkdownToPm agree on a markerChip node for the fixture", () => {
    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(FIXTURE, schema);
    let sawChip = false;
    parse.doc.descendants((node) => {
      if (node.type.name === "markerChip") sawChip = true;
    });
    expect(sawChip).toBe(true);
  });
});
