// @vitest-environment jsdom
//
// Issue #208 part A — ProseMarkdown must never drop a sentence along with a
// marker.
//
// CommonMark HTML block kind 2: a `<!--` at the start of a line (or right after
// a list-item prefix) opens an HTML block that runs to the END of the line
// containing `-->`. With `skipHtml` and nothing else, that block — marker AND
// the prose sharing its line — was dropped. Elena's guest payload contained
// "Pilot partners are listed in product/pilot-partners.md." and no guest
// surface rendered it: the reader was shown less than the document said,
// silently.
//
// The daemon's own writes never take that shape — `ownLineMarker` +
// `padMarkerForSplice` (packages/engine/src/docs/marker-ops.ts) put a markdown
// marker alone on its line, and 0 of the 80 markers in the live workspace have
// prose after the close. It is a hand edit or a foreign tool that produces it,
// which is exactly what a files-on-disk product has to survive.
//
// Two things must hold together, and one without the other is the bug:
//   1. every word of the prose reaches the DOM, and
//   2. no marker byte does.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProseMarkdown } from "../src/ui/markdown-view";
import { parseSourcePos } from "../src/workspaces/selection-anchor";

afterEach(cleanup);

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"private note"}} -->';

/** Neither the envelope nor its payload may appear as text anywhere. */
function expectNoMarkerBytes(root: HTMLElement): void {
  const text = root.textContent ?? "";
  expect(text).not.toContain("@draftmesh");
  expect(text).not.toContain("<!--");
  expect(text).not.toContain("-->");
  expect(text).not.toContain("private note");
  expect(root.innerHTML).not.toContain("@draftmesh");
}

describe("ProseMarkdown — prose sharing a line with a marker (issue #208 part A)", () => {
  it("renders the sentence that follows a line-start marker", () => {
    const content =
      `- **R3.** Invitations sent during setup are d\n` +
      `${MARKER} Pilot partners are listed in product/pilot-partners.md.\n`;
    const { container } = render(<ProseMarkdown content={content} />);

    expect(container.textContent).toContain("Pilot partners are listed in product/pilot-partners.md.");
    expect(container.textContent).toContain("Invitations sent during setup are d");
    expectNoMarkerBytes(container);
  });

  it("renders a list item whose marker sits just past the bullet", () => {
    const { container } = render(
      <ProseMarkdown content={`- ${MARKER}**R3.** Invitations\n`} />
    );
    const item = container.querySelector("li");
    expect(item?.textContent).toBe("R3. Invitations");
    expect(container.querySelector("strong")?.textContent).toBe("R3.");
    expectNoMarkerBytes(container);
  });

  it("renders a paragraph whose FIRST line is nothing but a marker", () => {
    const { container } = render(
      <ProseMarkdown content={`${MARKER}\nThe rollout is risky.\n`} />
    );
    expect(container.textContent).toContain("The rollout is risky.");
    expectNoMarkerBytes(container);
  });

  it("keeps a mid-line marker's surrounding prose (the case that always worked)", () => {
    const { container } = render(
      <ProseMarkdown content={`Risks are d ${MARKER} and listed below.\n`} />
    );
    expect(container.textContent).toContain("Risks are d");
    expect(container.textContent).toContain("and listed below.");
    expectNoMarkerBytes(container);
  });

  it("still stamps RAW document offsets on every block", () => {
    // The whole contract downstream (`selection-anchor.ts`, marker-locate,
    // live-preview's block ranges) is that data-sourcepos indexes the RAW
    // document. Slicing the raw content at a heading's stamped span must
    // therefore reproduce that heading's source, markers and all.
    const content = `${MARKER}\n# Rollout risks\n\nBody prose.\n`;
    const { container } = render(<ProseMarkdown content={content} />);

    const heading = container.querySelector("h1");
    const pos = parseSourcePos(heading?.getAttribute("data-sourcepos") ?? "");
    expect(pos).not.toBeNull();
    expect(content.slice(pos!.startOffset, pos!.endOffset)).toBe("# Rollout risks");
  });

  it("renders an ordinary document identically to before (no marker, no change)", () => {
    const content = "# Title\n\nA **bold** word and a [link](x.md).\n";
    const { container } = render(<ProseMarkdown content={content} />);
    expect(container.querySelector("h1")?.textContent).toBe("Title");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    const para = container.querySelector("p");
    const pos = parseSourcePos(para?.getAttribute("data-sourcepos") ?? "");
    expect(content.slice(pos!.startOffset, pos!.endOffset)).toBe(
      "A **bold** word and a [link](x.md)."
    );
  });

  it("shows the empty-document note only for a genuinely empty string", () => {
    const empty = render(<ProseMarkdown content="   " />);
    expect(empty.container.textContent).toContain("This document is empty.");
    cleanup();
    // A document that is nothing but a marker is NOT claimed to be empty — it
    // renders a blank prose area, exactly as it did before the strip landed.
    const markerOnly = render(<ProseMarkdown content={MARKER} />);
    expect(markerOnly.container.textContent).not.toContain("This document is empty.");
    expectNoMarkerBytes(markerOnly.container);
  });
});
