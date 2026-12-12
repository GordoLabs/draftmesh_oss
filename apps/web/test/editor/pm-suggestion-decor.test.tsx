// @vitest-environment jsdom
//
// Suggestion tracked-changes decoration coverage (pm-suggestion-decor.ts)
// inside the live Phase 2a PM surface. Mirrors marker-chip-pm-node.test.tsx's
// jsdom setup/PmEditor-via-ref conventions, and suggestion-decor.test.ts's
// marker-fixture conventions (real `serializeMarker` envelopes, not
// hand-rolled marker strings).

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { serializeMarker, type Annotation, type SuggestionOp } from "@draftmesh/contracts";

import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// marker-chip-pm-node.test.tsx / pm-editor-scaffold.test.tsx.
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

function suggestionAnnotation(
  id: string,
  op: SuggestionOp,
  replacement: string | undefined,
  anchor: string
): Annotation {
  return {
    type: "suggestion",
    id,
    author: "alice",
    status: "open",
    replies: [],
    anchor,
    spliceByteOffset: 0,
    payload: { op, replacement },
  };
}

/** Serialize `annotation`'s marker envelope. Throws on failure, same as suggestion-decor.test.ts's own helper. */
function marker(annotation: Annotation): string {
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
  return ser.marker;
}

async function mountEditor(source: string): Promise<{
  ref: React.RefObject<PmEditorHandle | null>;
  container: HTMLElement;
}> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () => render(<PmEditor ref={ref} source={source} />));
  return { ref, container };
}

describe("pm-suggestion-decor", () => {
  it("(a) a replace suggestion renders a del wrapping the anchor and an ins carrying the replacement", async () => {
    const annotation = suggestionAnnotation("s-replace", "replace", "ship by Q4", "ship by Q3");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n`;

    const { container } = await mountEditor(source);

    // #1532: the quote and the replacement share `ship by `, so only the
    // changed word is struck and inserted, right after the shared words.
    const del = container.querySelector(".dm-suggest-del");
    expect(del).not.toBeNull();
    expect(del!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(del!.textContent).toBe("Q3");
    expect(del!.previousSibling?.textContent).toBe("Plan: ship by ");

    const ins = container.querySelector(".dm-suggest-ins");
    expect(ins).not.toBeNull();
    expect(ins!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(ins!.textContent).toBe("Q4");
    expect(del!.nextElementSibling).toBe(ins);
  });

  it("(a2) #1532: a widened replace strikes only the changed word and inserts only its replacement", async () => {
    // #1511 grew the fine quote `bar` to `foo bar baz` and carried the grown
    // words into the replacement; only `bar` → `QUX` is the edit.
    const annotation = suggestionAnnotation("s-wide", "replace", "foo QUX baz", "foo bar baz");
    const source = `Lead foo bar baz tail.${marker(annotation)}\n`;

    const { container } = await mountEditor(source);

    const dels = container.querySelectorAll(".dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("bar");
    expect(dels[0]!.previousSibling?.textContent).toBe("Lead foo ");
    const ins = container.querySelectorAll(".dm-suggest-ins");
    expect(ins).toHaveLength(1);
    expect(ins[0]!.textContent).toBe("QUX");
    expect(dels[0]!.nextElementSibling).toBe(ins[0]);
  });

  it("(a3) #1532: a widened replace that only deletes a space strikes that space and inserts nothing", async () => {
    const annotation = suggestionAnnotation("s-space", "replace", "onemore", "one more");
    const source = `word one more${marker(annotation)}\n`;

    const { container } = await mountEditor(source);

    const dels = container.querySelectorAll(".dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe(" ");
    expect(dels[0]!.previousSibling?.textContent).toBe("word one");
    expect(container.querySelector(".dm-suggest-ins")).toBeNull();
  });

  it("(a4) #1532: a widened replace that only inserts draws its insertion at the point, striking nothing", async () => {
    const annotation = suggestionAnnotation("s-add", "replace", "one big more", "one more");
    const source = `word one more${marker(annotation)}\n`;

    const { container } = await mountEditor(source);

    expect(container.querySelector(".dm-suggest-del")).toBeNull();
    const ins = container.querySelectorAll(".dm-suggest-ins");
    expect(ins).toHaveLength(1);
    expect(ins[0]!.textContent).toBe("big ");
    expect(container.querySelector("p")!.textContent).toContain("word one big more");
  });

  it("(b) a delete suggestion renders a del only, no ins", async () => {
    const annotation = suggestionAnnotation("s-delete", "delete", undefined, "ship by Q3");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n`;

    const { container } = await mountEditor(source);

    const del = container.querySelector(".dm-suggest-del");
    expect(del).not.toBeNull();
    expect(del!.textContent).toBe("ship by Q3");
    expect(container.querySelector(".dm-suggest-ins")).toBeNull();
  });

  it("(c) an insert suggestion renders an ins only, positioned after the anchor, anchor itself undecorated", async () => {
    // Marker placed at the END of the paragraph (not immediately after the
    // anchor) so its own rendered chip doesn't sit between the anchor and
    // the inserted replacement — nearOffset/occurrence disambiguation isn't
    // in play here since "ship by Q3" occurs only once.
    const annotation = suggestionAnnotation("s-insert", "insert", " (tentative)", "ship by Q3");
    const source = `Plan: ship by Q3 for launch.${marker(annotation)}\n`;

    const { container } = await mountEditor(source);

    expect(container.querySelector(".dm-suggest-del")).toBeNull();

    const ins = container.querySelector(".dm-suggest-ins");
    expect(ins).not.toBeNull();
    expect(ins!.textContent).toBe(" (tentative)");

    // The anchor text stays plain: the paragraph's full text still contains
    // "ship by Q3" immediately followed by the inserted replacement, then the
    // rest of the sentence — nothing wraps the anchor itself.
    const paragraph = container.querySelector("p")!;
    expect(paragraph.textContent).toContain("ship by Q3 (tentative) for launch.");
  });

  it("(d) duplicate anchor text: decorates the SECOND occurrence when the marker sits after it (nearOffset/occurrenceIndex plumbing)", async () => {
    const annotation = suggestionAnnotation("s-near", "replace", "ETA Q4", "ship by Q3");
    const source = `ship by Q3, then ship by Q3${marker(annotation)} again.\n`;

    const { container } = await mountEditor(source);

    // Prove it's the SECOND occurrence: the text immediately BEFORE the del
    // is "ship by Q3, then " (the first occurrence, left plain) — if the
    // FIRST occurrence had been decorated instead, there would be no text
    // before it at all.
    const del = container.querySelector(".dm-suggest-del")!;
    expect(del).not.toBeNull();
    expect(del.textContent).toBe("ship by Q3");
    expect(del.previousSibling?.textContent).toBe("ship by Q3, then ");

    const ins = del.nextElementSibling!;
    expect(ins.classList.contains("dm-suggest-ins")).toBe(true);
    expect(ins.textContent).toBe("ETA Q4");

    // Whatever the marker chip itself renders as (a "💬" chip) sits after the
    // ins and before the tail of the SECOND occurrence's own sentence.
    const chip = ins.nextElementSibling!;
    expect(chip.classList.contains("dm-marker-chip")).toBe(true);
    expect(chip.nextSibling?.textContent).toBe(" again.");
  });

  it("(e) an orphaned suggestion (anchor text absent from the doc) renders no decoration and does not throw", async () => {
    const annotation = suggestionAnnotation("s-orphan", "replace", "whatever", "text that was removed entirely");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n`;

    const { container } = await mountEditor(source);

    expect(container.querySelector(".dm-suggest-del")).toBeNull();
    expect(container.querySelector(".dm-suggest-ins")).toBeNull();
  });

  it("(f) typing elsewhere in the doc keeps the decoration attached to the anchor text (mapped, not recomputed)", async () => {
    const annotation = suggestionAnnotation("s-map", "replace", "ship by Q4", "ship by Q3");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n\nSecond paragraph.\n`;

    const { ref, container } = await mountEditor(source);
    const editor = ref.current!.editor!;

    // #1532: only the changed word of `ship by Q3` → `ship by Q4` is struck.
    expect(container.querySelector(".dm-suggest-del")?.textContent).toBe("Q3");
    expect(container.querySelector(".dm-suggest-del")?.previousSibling?.textContent).toBe("Plan: ship by ");

    // Insert text at the very start of the doc — shifts every later position
    // forward without touching the anchored quote. If decorations weren't
    // being mapped through the transaction, this insert would desync them
    // from the underlying text.
    act(() => {
      editor.commands.insertContentAt(0, "PREFIX ");
    });

    const del = container.querySelector(".dm-suggest-del");
    expect(del).not.toBeNull();
    expect(del!.textContent).toBe("Q3");
    expect(del!.previousSibling?.textContent).toMatch(/Plan: ship by $/);
  });

  it("(g) a replacement containing HTML-looking text renders as literal text, never markup", async () => {
    const payload = '<img src=x onerror="alert(1)">';
    const annotation = suggestionAnnotation("s-html", "replace", payload, "ship by Q3");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n`;

    const { container } = await mountEditor(source);

    const ins = container.querySelector(".dm-suggest-ins")!;
    expect(ins).not.toBeNull();
    expect(ins.textContent).toBe(payload);
    expect(ins.querySelector("img")).toBeNull();
    expect(ins.children.length).toBe(0);
  });

  it("(h) visual parity: class names and data attribute match the CM6 surface's contract", async () => {
    const annotation = suggestionAnnotation("s-parity", "replace", "ship by Q4", "ship by Q3");
    const source = `Plan: ship by Q3${marker(annotation)} for launch.\n`;

    const { container } = await mountEditor(source);

    const del = container.querySelector(".dm-suggest-del")!;
    const ins = container.querySelector(".dm-suggest-ins")!;
    expect(del.tagName).toBe("DEL");
    expect(ins.tagName).toBe("INS");
    expect(del.classList.contains("dm-suggest-del")).toBe(true);
    // The widget also carries ProseMirror's own bookkeeping class
    // ("ProseMirror-widget") — that's framework plumbing, not part of the
    // shared CSS contract, so this only asserts OUR class is present.
    expect(ins.classList.contains("dm-suggest-ins")).toBe(true);
    expect(del.getAttribute("data-dm-suggestion-id")).toBe("s-parity");
    expect(ins.getAttribute("data-dm-suggestion-id")).toBe("s-parity");
  });

  it("(j) of two identical images, the one the marker sits on is struck — the stripped-anchor index transfers (#231)", async () => {
    const anchor = "![chart](https://x.example/chart.png) here";
    const annotation = suggestionAnnotation("s-second-img", "delete", undefined, anchor);
    const source = `${anchor} and ${anchor}${marker(annotation)}.\n`;

    const { container } = await mountEditor(source);

    const images = Array.from(container.querySelectorAll(".dm-pm-image"));
    expect(images).toHaveLength(2);
    expect(images[0]!.closest("del")).toBeNull();
    expect(images[1]!.closest("del")).not.toBeNull();
    const dels = Array.from(container.querySelectorAll('del[data-dm-suggestion-id="s-second-img"]'));
    expect(dels.map((d) => d.textContent).join("")).toBe(" here");
  });

  it("(i) an anchor crossing an inline-bold boundary still decorates (stripped-anchor fallback)", async () => {
    // Live-reported 2026-07-07: a type-over whose selection crossed a
    // `**bold**` boundary captured a raw anchor containing the `**`
    // delimiters; the projected text has none, the exact match failed, and
    // the suggestion silently degraded to a bare chip that read as a
    // comment. The fallback matches the syntax-stripped anchor instead.
    const annotation = suggestionAnnotation(
      "s-cross",
      "replace",
      "a sample **document**",
      "a demo **document**"
    );
    const source = `This is a demo **document** today.${marker(annotation)}\n`;

    const { container } = await mountEditor(source);

    const dels = Array.from(container.querySelectorAll('del[data-dm-suggestion-id="s-cross"]'));
    expect(dels.length).toBeGreaterThan(0);
    // The span crosses a mark boundary, so PM may emit several del segments —
    // together they must cover exactly the projected (delimiter-free) anchor.
    expect(dels.map((d) => d.textContent).join("")).toBe("a demo document");

    const ins = container.querySelector('ins[data-dm-suggestion-id="s-cross"]');
    expect(ins).not.toBeNull();
    // Replacement displays as it would READ once accepted — delimiters stripped.
    expect(ins!.textContent).toBe("a sample document");
  });
});

describe("pm-suggestion-decor — an added table row in an editable table (#1172 Unit 6)", () => {
  const STAMP = {
    marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const },
    commitAuthor: { name: "Aria", email: "aria@example.test" },
    usedFallback: false,
  };
  const TABLE = [
    "| ID | Requirement | Status |",
    "| :--- | :---: | ---: |",
    "| R1 | Export keeps the record | Yes |",
    "| R2 | Guest links expire | No |",
    "",
    "After.",
    "",
  ].join("\n");

  function suggest(content: string, quote: string, payload: { op: "insert"; replacement: string } | { op: "delete" }): string {
    const at = content.indexOf(quote);
    const added = computeAddMarker(
      content,
      { type: "suggestion", baseVersionId: "v1", anchor: { quote, spliceByteOffset: at + quote.length }, payload },
      STAMP,
      "specs/r.md"
    );
    if (!added.ok) throw new Error(`computeAddMarker refused the fixture: ${added.code}`);
    return added.newContent;
  }

  function rows(container: HTMLElement): HTMLTableRowElement[] {
    const tbody = container.querySelector("table[data-dm-table] > tbody");
    if (tbody === null) throw new Error("no editable table rendered");
    return [...tbody.children].filter((el): el is HTMLTableRowElement => el.tagName === "TR");
  }

  it("draws a widget row of <ins> cells inside the tbody, before the row it pushes down", async () => {
    const source = suggest(TABLE, "| R1 | Export keeps the record | Yes |", {
      op: "insert",
      replacement: "\n| R1a | Rows can be added | No |",
    });
    const { container } = await mountEditor(source);
    const all = rows(container);
    // Header, R1, the added row, R2 — the header sits in the same tbody on this surface.
    expect(all).toHaveLength(4);
    expect(all.map((r) => r.cells[0]?.textContent)).toEqual(["ID", "R1", "R1a", "R2"]);
    const added = all[2]!;
    expect(added.classList.contains("dm-suggest-added-row")).toBe(true);
    expect([...added.cells].map((c) => c.querySelector("ins.dm-suggest-ins")?.textContent)).toEqual([
      "R1a",
      "Rows can be added",
      "No",
    ]);
    expect([...added.cells].map((c) => c.style.textAlign)).toEqual(["left", "center", "right"]);
    expect(added.getAttribute("data-dm-suggestion-id")).toBe(added.querySelector("ins")?.getAttribute("data-dm-suggestion-id"));
    // Nothing is struck, and the doc itself still has three rows.
    expect(container.querySelector("del")).toBeNull();
  });

  it("an insert after the delimiter goes first among the body rows; after the last row, last", async () => {
    const first = await mountEditor(
      suggest(TABLE, "| :--- | :---: | ---: |", { op: "insert", replacement: "\n| R0 | First | Yes |" })
    );
    expect(rows(first.container).map((r) => r.cells[0]?.textContent)).toEqual(["ID", "R0", "R1", "R2"]);
    expect(rows(first.container)[1]!.classList.contains("dm-suggest-added-row")).toBe(true);
    cleanup();

    const last = await mountEditor(
      suggest(TABLE, "| R2 | Guest links expire | No |", { op: "insert", replacement: "\n| R3 | Last | No |" })
    );
    expect(rows(last.container).map((r) => r.cells[0]?.textContent)).toEqual(["ID", "R1", "R2", "R3"]);
    expect(rows(last.container)[3]!.classList.contains("dm-suggest-added-row")).toBe(true);
  });

  it("an EOL-prefixed row delete strikes every cell of that row", async () => {
    const { container } = await mountEditor(suggest(TABLE, "\n| R1 | Export keeps the record | Yes |", { op: "delete" }));
    const r1 = rows(container)[1]!;
    expect([...r1.cells].map((c) => c.querySelector("del.dm-suggest-del")?.textContent)).toEqual([
      "R1",
      "Export keeps the record",
      "Yes",
    ]);
    expect(rows(container)[2]!.querySelector("del")).toBeNull();
    expect(container.querySelector(".dm-suggest-added-row")).toBeNull();
  });
});
