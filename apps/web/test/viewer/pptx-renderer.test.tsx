// @vitest-environment jsdom
//
// Issue #146, browser half: the .pptx preview renders a REAL deck (built
// part-by-part in test/helpers/pptx-fixture.ts, not a stand-in) as ordered
// slide cards with text, notes and images — and never throws, whatever the
// bytes.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import PptxRenderer from "../../src/viewer/renderers/pptx-renderer";
import {
  buildLargePptx,
  buildPptx,
  corruptPptxBytes,
  tinyPngBytes,
} from "../../../../test/helpers/pptx-fixture";

afterEach(() => {
  cleanup();
});

function mount(bytes: Uint8Array): void {
  render(<PptxRenderer bytes={bytes} path="pitch.pptx" format="pptx" />);
}

function cards(): Element[] {
  return [...document.querySelectorAll("[data-dm-pptx-slide]")];
}

describe("PptxRenderer", () => {
  it("renders one card per slide, in the deck's own order", async () => {
    // Slide part names and rel ids both run counter to deck order: card order
    // can only be right if p:sldIdLst is honoured through the rels file.
    mount(
      buildPptx({
        crossedRels: true,
        slides: [
          { title: "Why now", body: ["The market moved"] },
          { title: "The ask", body: ["Two engineers"] },
        ],
      })
    );

    await screen.findByText("Why now");
    expect(cards().map((card) => card.getAttribute("data-dm-pptx-slide-number"))).toEqual(["1", "2"]);
    expect(cards()[0]?.textContent).toContain("Why now");
    expect(cards()[1]?.textContent).toContain("The ask");
    expect(screen.getByText("The market moved")).toBeTruthy();
  });

  it("shows body, table and grouped-shape text, and never the layout's prompt", async () => {
    mount(
      buildPptx({
        slides: [
          {
            title: "Mixed",
            body: ["placeholder line"],
            grouped: ["inside a group"],
            table: ["Region", "Revenue"],
            footer: "Confidential",
          },
        ],
      })
    );

    await screen.findByText("Mixed");
    const card = cards()[0] as Element;
    expect(card.textContent).toContain("inside a group");
    expect(card.textContent).toContain("Region");
    expect(card.textContent).not.toContain("Confidential");
    expect(document.body.textContent).not.toContain("Click to add title");
  });

  it("keeps speaker notes collapsed by default, but present", async () => {
    mount(buildPptx({ slides: [{ title: "Pricing", notes: ["expect the discount question"] }] }));

    await screen.findByText("Pricing");
    const details = document.querySelector("[data-dm-pptx-notes]") as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("expect the discount question");
  });

  it("draws an embedded image as a data: URL the CSP allows", async () => {
    mount(
      buildPptx({
        slides: [{ title: "Chart", images: [{ name: "img1.png", bytes: tinyPngBytes() }] }],
      })
    );

    const image = await screen.findByRole("img");
    expect(image.getAttribute("src")?.startsWith("data:image/png;base64,")).toBe(true);
    expect(image.getAttribute("alt")).toBe("Picture from slide 1");
  });

  it("states a picture it cannot draw rather than showing a broken image", async () => {
    mount(buildPptx({ slides: [{ title: "Vector", images: [{ name: "diagram.emf" }] }] }));

    await screen.findByText("Vector");
    expect(screen.queryByRole("img")).toBeNull();
    expect(document.querySelector("[data-dm-pptx-slide-notes]")?.textContent).toContain(
      "not shown"
    );
  });

  it("says on every deck that the layout is approximate, and points at Download", async () => {
    mount(buildPptx({ slides: [{ title: "One" }] }));

    await screen.findByText("One");
    const notes = document.querySelector("[data-dm-pptx-deck-notes]")?.textContent ?? "";
    expect(notes).toContain("Layout is approximate");
    expect(notes).toContain("Layout approximate — Download for the original.");
  });

  it("caps the number of cards and says how many slides it left out", async () => {
    mount(buildLargePptx(140, 1));

    await waitFor(() => expect(cards().length).toBeGreaterThan(0));
    expect(cards()).toHaveLength(100);
    expect(document.querySelector("[data-dm-pptx-deck-notes]")?.textContent).toContain(
      "40 further slides are not shown"
    );
  });

  it("renders a stated dead end for bytes it cannot open — never a throw", async () => {
    mount(corruptPptxBytes());

    await screen.findByText("This presentation could not be previewed.");
    expect(document.querySelector("[data-dm-pptx-preview]")).toBeNull();
  });
});
