// Issue #146: how many times `readPptx` OPENS THE CONTAINER, which is the one
// cost that does not show up in any byte or character ceiling.
//
// Opening a zip re-reads its central directory and decodes every entry name in
// it, so a call costs O(entries in the file) whether it wants one part or
// fifty. Slides are the one OOXML part list with no small cap on it — a deck
// may name a thousand, where a workbook's sheets are capped at 64 — so a
// reader that opens the container once per slide is quadratic in a number the
// uploader chooses. Measured on the per-slide shape: a 3 MiB deck of 1,000
// slides padded with 20,000 entries the reader never wants took THIRTY SECONDS
// of synchronous work. `EXTRACT_TIMEOUT_MS` is 10s and can only discard the
// result, never cancel the work — and in the cloud host that is one tenant's
// upload stalling every other tenant's request.
//
// Wall clock is what a reader feels, but it is not what this asserts: a timing
// bound in a 400-file parallel suite is a flake generator. The container-open
// COUNT is the same invariant, measured exactly, so this test costs
// milliseconds and cannot go yellow under load.

import { describe, expect, it, vi } from "vitest";

let containerOpens = 0;

vi.mock("fflate", async (importOriginal) => {
  const real = await importOriginal<typeof import("fflate")>();
  return {
    ...real,
    unzipSync: (...args: Parameters<typeof real.unzipSync>) => {
      containerOpens += 1;
      return real.unzipSync(...args);
    },
  };
});

const { readPptx } = await import("../../src/docs/ooxml/pptx.js");
const { buildPptx } = await import("../../../../test/helpers/pptx-fixture.js");

function deckOf(slideCount: number): Uint8Array {
  const slides = [];
  for (let n = 1; n <= slideCount; n += 1) {
    slides.push({
      title: `Slide ${n}`,
      body: [`body ${n}`],
      notes: [`note ${n}`],
      images: [{ name: `img${n}.png` }],
    });
  }
  return buildPptx({ slides });
}

describe("readPptx — container opens", () => {
  it("reads slides in batches, not one container open per slide", () => {
    const bytes = deckOf(200);

    containerOpens = 0;
    const deck = readPptx(bytes, { maxSlides: 200, includeImages: true });

    expect(deck.slides).toHaveLength(200);
    // Every slide is still fully read — batching is not a shortcut.
    expect(deck.slides[199]?.title).toBe("Slide 200");
    expect(deck.slides[199]?.notes).toEqual(["note 200"]);
    expect(deck.slides[199]?.images).toHaveLength(1);

    // The counter has to be MEASURING before its ceiling means anything: a
    // mock that silently failed to take effect reads zero, and zero passes
    // every upper bound there is.
    expect(containerOpens).toBeGreaterThan(0);
    // One manifest pass, then at most a few passes per batch of slides. The
    // per-slide shape this replaced scores 601 opens for the same deck.
    expect(containerOpens).toBeLessThanOrEqual(40);
  });

  it("costs no more opens for a deck with ten times the slides than linearly", () => {
    containerOpens = 0;
    readPptx(deckOf(20), { maxSlides: 200, includeImages: true });
    const small = containerOpens;

    containerOpens = 0;
    readPptx(deckOf(200), { maxSlides: 200, includeImages: true });
    const large = containerOpens;

    // Ten times the slides, at most ten times the opens plus the fixed
    // manifest pass — i.e. the cost is per BATCH, never per slide.
    expect(large).toBeLessThanOrEqual(small * 10);
    expect(large).toBeLessThan(200);
  });
});
