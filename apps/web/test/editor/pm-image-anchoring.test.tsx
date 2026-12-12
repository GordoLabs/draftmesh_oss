// @vitest-environment jsdom
//
// Issue #170 part 2: suggestion/marker anchoring ACROSS an image.
//
// The bug: a stored anchor is a RAW source quote, and both decoration layers
// retry a failed exact match with `stripInlineMarkdown`, whose rule for an
// image is `![alt](url)` → `alt`. The PM-side walk contributed NOTHING for an
// image, so the two walks disagreed, the stripped retry missed too, and a
// suggestion whose window crossed an image rendered no del/ins at all — it
// degraded to a bare chip that reads as a comment.
//
// The direction of the fix is forced, not chosen: an anchor's offsets are BYTE
// offsets into the markdown source (they are what the daemon's accept splices
// against), so the source-side projection may not move. The PM walk moved to
// meet it, contributing the image's alt text.
//
// jsdom setup/PmEditor-via-ref conventions follow pm-suggestion-decor.test.tsx.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { serializeMarker, type Annotation, type SuggestionOp } from "@draftmesh/contracts";

import { PmEditor } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { anchorDisplayText, stripInlineMarkdown } from "../../src/workspaces/anchor-display";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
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

function marker(annotation: Annotation): string {
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
  return ser.marker;
}

async function mountEditor(source: string): Promise<HTMLElement> {
  const { container } = await act(async () => render(<PmEditor source={source} />));
  return container;
}

/** Every del span this suggestion produced, concatenated — a match can be split across text runs and the image atom. */
function delTextFor(container: HTMLElement, id: string): string {
  return Array.from(container.querySelectorAll(`del[data-dm-suggestion-id="${id}"]`))
    .map((el) => el.textContent ?? "")
    .join("");
}

describe("pm image anchoring: a suggestion spanning an image", () => {
  it("(a) a replace whose anchor window crosses an image decorates instead of degrading to a bare chip", async () => {
    const annotation = suggestionAnnotation(
      "s-across",
      "replace",
      "See the new logo plus",
      "See ![Logo](img/logo.png) plus"
    );
    const source = `See ![Logo](img/logo.png) plus${marker(annotation)} tail.\n`;

    const container = await mountEditor(source);

    // The del must exist at all — that is the whole regression. Before the two
    // walks agreed, this query returned nothing.
    const dels = container.querySelectorAll('del[data-dm-suggestion-id="s-across"]');
    expect(dels.length).toBeGreaterThan(0);
    // It covers the prose on BOTH sides of the image, so the strike really
    // reads across the picture rather than stopping at it.
    expect(delTextFor(container, "s-across")).toContain("See ");
    expect(delTextFor(container, "s-across")).toContain(" plus");

    // The image itself is inside the struck range, not orphaned beside it.
    const image = container.querySelector("[data-dm-image]");
    expect(image).not.toBeNull();
    expect(image!.closest('del[data-dm-suggestion-id="s-across"]')).not.toBeNull();

    const ins = container.querySelector('ins[data-dm-suggestion-id="s-across"]');
    expect(ins).not.toBeNull();
    expect(ins!.textContent).toBe("See the new logo plus");
  });

  it("(b) a delete anchored on the image's ALT TEXT alone strikes the whole image", async () => {
    // An atom has no interior PM positions, so a match that merely touches its
    // alt clamps to the atom's own boundaries — covering the whole image is
    // the only thing a decoration over an atom can honestly mean.
    const annotation = suggestionAnnotation("s-alt", "delete", undefined, "Logo");
    const source = `Header ![Logo](img/logo.png) footer${marker(annotation)}.\n`;

    const container = await mountEditor(source);

    const del = container.querySelector('del[data-dm-suggestion-id="s-alt"]');
    expect(del).not.toBeNull();
    expect(del!.querySelector("[data-dm-image]")).not.toBeNull();
    // Nothing beyond the image is struck: the surrounding prose stays clean.
    expect(delTextFor(container, "s-alt")).not.toContain("Header");
    expect(delTextFor(container, "s-alt")).not.toContain("footer");
  });

  it("(c) control — a suggestion anchored on prose beside an image still strikes only that prose", async () => {
    const annotation = suggestionAnnotation("s-beside", "replace", "footer text", "footer");
    const source = `Header ![Logo](img/logo.png) footer${marker(annotation)}.\n`;

    const container = await mountEditor(source);

    // #1532: `footer` → `footer text` only adds ` text` after the shared
    // `footer`, so nothing is struck and the insertion lands after the prose.
    expect(container.querySelector('del[data-dm-suggestion-id="s-beside"]')).toBeNull();
    const ins = container.querySelectorAll('ins[data-dm-suggestion-id="s-beside"]');
    expect(ins).toHaveLength(1);
    expect(ins[0]!.textContent).toBe(" text");
    expect(ins[0]!.previousSibling?.textContent).toBe(" footer");
    const image = container.querySelector("[data-dm-image]");
    expect(image!.closest('del[data-dm-suggestion-id="s-beside"]')).toBeNull();
    expect(image!.closest('ins[data-dm-suggestion-id="s-beside"]')).toBeNull();
  });

  it("(d) an image with an EMPTY alt contributes nothing, so nearby prose still matches contiguously", async () => {
    // `![](x.png)` projects no text on either side of the walk (the source-side
    // strip yields "" for it too), so a suggestion anchored across it sees the
    // surrounding prose join up — the two walks agree here as well.
    const annotation = suggestionAnnotation("s-empty", "delete", undefined, "left ![](x.png) right");
    const source = `left ![](x.png) right${marker(annotation)}\n`;

    const container = await mountEditor(source);

    expect(stripInlineMarkdown("left ![](x.png) right")).toBe("left  right");
    const del = container.querySelector('del[data-dm-suggestion-id="s-empty"]');
    expect(del).not.toBeNull();
    expect(delTextFor(container, "s-empty")).toContain("left");
    expect(delTextFor(container, "s-empty")).toContain("right");
  });
});

describe("pm image anchoring: where the two walks agree, and where they honestly do not", () => {
  const schema = buildPmSchema();

  /** The text the PM-side walk contributes for the (single) image in `source`. */
  function pmAlt(source: string): string {
    const parse = parseMarkdownToPm(source, schema);
    let alt = "";
    parse.doc.descendants((node) => {
      if (node.type.name === "image") alt = String(node.attrs["alt"] ?? "");
      return true;
    });
    return alt;
  }

  it("agrees for a FORMATTED label — mdast's alt is the label's plain text, which is what the strip leaves too", () => {
    // The two sides derive alt differently: the PM walk reads mdast's `alt`
    // (an accumulation of the label's text tokens), the source side takes the
    // raw label bytes and de-punctuates them. For every label the strip's
    // regex can parse, including formatted ones, they land on the same string.
    for (const [source, expected] of [
      ["![*em*](x.png)", "em"],
      ["![**b**](x.png)", "b"],
      ["![`c`](x.png)", "c"],
      ["![a_b](x.png)", "a_b"],
    ] as const) {
      expect(pmAlt(`${source}\n`), source).toBe(expected);
      expect(stripInlineMarkdown(source), source).toBe(expected);
    }
  });

  it("v1 LIMITATION, pinned: a label with an escaped or nested `]` keeps the old bare-chip behaviour", () => {
    // `stripInlineMarkdown`'s label class is `[^\]]*`, so it does not
    // recognize these as images at ALL and leaves the whole `![…](…)` in
    // place. The fallback anchor therefore still contains image syntax the
    // projected text does not have, the match fails, and the suggestion shows
    // as a bare chip — exactly the pre-#170 behaviour for this narrow shape.
    // It is a missed decoration, never a wrong anchor: a STORED anchor is raw
    // source bytes and is not derived from either walk (pinned by the
    // pmSelectionToAnchor cases below).
    for (const source of ["![a\\]b](x.png)", "![a [in] b](x.png)"]) {
      expect(stripInlineMarkdown(source), source).toBe(source);
      expect(pmAlt(`${source}\n`), source).not.toBe(source);
    }
  });
});

describe("pm image anchoring: a comment anchored on alt text", () => {
  const schema = buildPmSchema();
  const source = "See ![Logo](img/logo.png) plus tail.\n";

  it("selecting the image stores the RAW source span and reads back as the alt text", () => {
    const parse = parseMarkdownToPm(source, schema);
    const from = 1 + "See ".length;
    const result = pmSelectionToAnchor(parse.doc, from, from + 1, parse);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Stored: raw bytes, because re-anchoring searches the SOURCE.
    expect(result.hint.quote).toBe("![Logo](img/logo.png)");
    // Shown: the alt text, which is what the reader can actually see.
    expect(anchorDisplayText(result.hint.quote)).toBe("Logo");
  });

  it("a selection crossing the image reads back exactly as the words the two walks project", () => {
    // THE agreement statement. The human-facing projection of the stored quote
    // and the text the PM anchoring walk searches are the same rule applied to
    // the same bytes — if these ever diverge, a suggestion over an image stops
    // matching and silently becomes a bare chip again.
    const parse = parseMarkdownToPm(source, schema);
    const from = 1;
    const to = 1 + "See ".length + 1 + " plus".length;
    const result = pmSelectionToAnchor(parse.doc, from, to, parse);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("See ![Logo](img/logo.png) plus");
    expect(stripInlineMarkdown(result.hint.quote)).toBe("See Logo plus");
    expect(anchorDisplayText(result.hint.quote)).toBe("See Logo plus");
  });

  it("v1 LIMITATION, pinned: commenting on an image with NO alt gives a blank displayed quote", () => {
    // Newly reachable: before #170 such a paragraph was an island, so this
    // selection failed `unmappable` and the comment could not be made at all.
    // The anchor itself is correct raw source; it is only the human-facing
    // projection that has nothing to show, because there is nothing on screen
    // to quote. The comments panel will render an empty quote for it.
    const bare = "![](x.png)\n";
    const parse = parseMarkdownToPm(bare, schema);
    const result = pmSelectionToAnchor(parse.doc, 1, 2, parse);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("![](x.png)");
    expect(anchorDisplayText(result.hint.quote)).toBe("");
  });
});

describe("pm image anchoring: the atom clamp keeps a decoration inside the image", () => {
  /**
   * These pin `localOffsetToPmPos`'s atom clamp — the guard that maps an
   * offset landing INSIDE an image's alt onto the atom's own boundary instead
   * of `pmStart + offset`. Without it the walk hands ProseMirror positions the
   * atom does not own, so a decoration silently over-reaches into whatever
   * follows the image; the (b)/(c) cases above do not catch that, because the
   * over-reach is a few characters and they only assert on whole words. Every
   * assertion here is written against the EXACT struck text.
   */

  /** The element the image NodeView rendered, with no fetcher — alt + filename. */
  function imageEl(container: HTMLElement): HTMLElement {
    const el = container.querySelector<HTMLElement>("[data-dm-image]");
    if (el === null) throw new Error("test setup: no image NodeView rendered");
    return el;
  }

  it("an alt-only anchor strikes the image and NOT one character more", async () => {
    const annotation = suggestionAnnotation("s-clamp-alt", "delete", undefined, "Logo");
    const source = `Header ![Logo](img/logo.png) footer${marker(annotation)}.\n`;

    const container = await mountEditor(source);

    // The struck text is exactly the image's own rendered text — no prefix of
    // " footer" bleeding in from past the atom's boundary.
    expect(delTextFor(container, "s-clamp-alt")).toBe(imageEl(container).textContent);
  });

  it("an anchor covering an image-only block does not swallow the marker chip after it", async () => {
    // The tightest case: the image is the block's ONLY content, so an
    // unclamped `pmStart + offset` runs straight off the end of the atom and
    // over the marker chip that follows it — and the `<ins>` widget, placed at
    // that same runaway position, disappears entirely.
    const annotation = suggestionAnnotation(
      "s-clamp-only",
      "replace",
      "A new logo",
      "![Logo](img/logo.png)"
    );
    const source = `![Logo](img/logo.png)${marker(annotation)}\n`;

    const container = await mountEditor(source);

    const del = container.querySelector('del[data-dm-suggestion-id="s-clamp-only"]');
    expect(del).not.toBeNull();
    expect(del!.querySelector("[data-dm-image]")).not.toBeNull();
    // The chip is a sibling of the strike, never inside it.
    expect(del!.querySelector("[data-marker-id]")).toBeNull();
    expect(delTextFor(container, "s-clamp-only")).toBe(imageEl(container).textContent);

    const ins = container.querySelector('ins[data-dm-suggestion-id="s-clamp-only"]');
    expect(ins).not.toBeNull();
    expect(ins!.textContent).toBe("A new logo");
  });

  it("an anchor STRICTLY INSIDE the alt never strikes text outside the image", async () => {
    // "og" occurs only inside "Logo". An atom has no interior positions, so
    // the honest answer is a zero-width strike at the image's own edge — the
    // one thing it must never be is a strike over the prose that follows.
    const annotation = suggestionAnnotation("s-clamp-inner", "replace", "OG", "og");
    const source = `See ![Logo](img/logo.png) after.${marker(annotation)}\n`;

    const container = await mountEditor(source);

    expect(delTextFor(container, "s-clamp-inner")).toBe("");
  });
});
