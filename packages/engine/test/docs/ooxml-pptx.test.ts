// Issue #146: the shared deck reader, against real PresentationML built in
// test/helpers/pptx-fixture.ts. This is the suite that matters most — the web
// slide cards and the daemon extractor are both thin layers over `readPptx`,
// so an indirection or a placeholder rule that is wrong here is wrong on both
// surfaces.

import { describe, expect, it } from "vitest";
import { imageContentType, readPptx } from "../../src/docs/ooxml/pptx.js";
import {
  buildLargePptx,
  buildPptx,
  corruptPptxBytes,
  tinyPngBytes,
} from "../../../../test/helpers/pptx-fixture.js";

describe("readPptx — slide order", () => {
  it("takes order from p:sldIdLst through the rels file, not from part names", () => {
    // Slide part names AND rel ids both run counter to deck order — the
    // everyday shape of a deck that has had slides reordered. A reader that
    // sorted by file name, or that read `p:sldId/@id`, gets this backwards.
    const bytes = buildPptx({
      crossedRels: true,
      slides: [
        { title: "Opening", body: ["alpha"] },
        { title: "Middle", body: ["beta"] },
        { title: "Closing", body: ["gamma"] },
      ],
    });

    const deck = readPptx(bytes);

    expect(deck.slides.map((s) => s.title)).toEqual(["Opening", "Middle", "Closing"]);
    expect(deck.slides.map((s) => s.number)).toEqual([1, 2, 3]);
    expect(deck.slides[0]?.body).toEqual(["alpha"]);
    expect(deck.slides[2]?.body).toEqual(["gamma"]);
  });

  it("never mistakes the master, layout or theme rels for slides", () => {
    const deck = readPptx(buildPptx({ slides: [{ title: "Only", body: ["one"] }] }));
    expect(deck.slides).toHaveLength(1);
  });

  it("caps slides and says how many it left out", () => {
    const deck = readPptx(buildLargePptx(6), { maxSlides: 2 });
    expect(deck.slides.map((s) => s.title)).toEqual(["Slide 1", "Slide 2"]);
    expect(deck.slidesOmitted).toBe(4);
  });
});

describe("readPptx — what counts as slide text", () => {
  it("separates the title placeholder from body text", () => {
    const deck = readPptx(
      buildPptx({ slides: [{ title: "Q3 plan", body: ["Grow the pipeline", "Hire two"] }] })
    );

    expect(deck.slides[0]?.title).toBe("Q3 plan");
    expect(deck.slides[0]?.body).toEqual(["Grow the pipeline", "Hire two"]);
  });

  it("reads a plain shape, a grouped shape and a table cell as body text", () => {
    const deck = readPptx(
      buildPptx({
        slides: [
          {
            title: "Mixed",
            body: ["placeholder line"],
            plain: ["free text box"],
            grouped: ["inside a group"],
            table: ["Region", "Revenue"],
          },
        ],
      })
    );

    // A table lives in a p:graphicFrame — enclosed by no p:sp at all. A reader
    // that flushed paragraphs on p:sp close drops every table on the deck.
    expect(deck.slides[0]?.body).toEqual([
      "placeholder line",
      "free text box",
      "inside a group",
      "Region",
      "Revenue",
    ]);
  });

  it("keeps a soft line break as a word boundary, not as glue", () => {
    // Hand-wrapped lines are `<a:br/>` between two runs of ONE paragraph, so
    // the two runs are adjacent in the XML. Dropping the break silently
    // fuses them — in the search index as much as on the card — which is the
    // exact failure the .docx extractor's header cites as its reason not to
    // hand-roll a scrape.
    const deck = readPptx(
      buildPptx({ slides: [{ title: "Q3", lineBreaks: ["Revenue", "up 40%"] }] })
    );

    expect(deck.slides[0]?.body).toEqual(["Revenue up 40%"]);
  });

  it("drops footer and slide-number furniture", () => {
    const deck = readPptx(
      buildPptx({
        slides: [{ title: "Real", body: ["content"], footer: "Confidential", slideNumber: "7" }],
      })
    );

    expect(deck.slides[0]?.body).toEqual(["content"]);
    expect(deck.slides[0]?.body.join(" ")).not.toContain("Confidential");
  });

  it("never surfaces the layout's prompt text as the author's content", () => {
    const deck = readPptx(buildPptx({ slides: [{ body: ["typed by a person"] }] }));

    expect(deck.slides[0]?.title).toBeUndefined();
    expect(JSON.stringify(deck)).not.toContain("Click to add title");
  });

  it("returns the author's dc:title, and nothing when there is none", () => {
    const titled = readPptx(buildPptx({ title: "Pitch", slides: [{ body: ["x"] }] }));
    expect(titled.title).toBe("Pitch");
    expect(readPptx(buildPptx({ slides: [{ body: ["x"] }] })).title).toBeUndefined();
  });
});

describe("readPptx — speaker notes", () => {
  it("follows the slide's OWN rels to its notes part, by relationship type", () => {
    const deck = readPptx(
      buildPptx({
        crossedRels: true,
        slides: [
          { title: "One", notes: ["remember the pricing objection"] },
          { title: "Two", notes: ["hand over to Dana here"] },
        ],
      })
    );

    expect(deck.slides[0]?.notes).toEqual(["remember the pricing objection"]);
    expect(deck.slides[1]?.notes).toEqual(["hand over to Dana here"]);
  });

  it("drops the notes page's thumbnail and slide-number furniture", () => {
    const deck = readPptx(
      buildPptx({ slides: [{ title: "One", notes: ["the real note"], notesThumbnail: true }] })
    );

    expect(deck.slides[0]?.notes).toEqual(["the real note"]);
  });

  it("is empty, not absent, for a slide with no notes part", () => {
    const deck = readPptx(buildPptx({ slides: [{ title: "One" }] }));
    expect(deck.slides[0]?.notes).toEqual([]);
  });
});

describe("readPptx — images", () => {
  it("does not inflate media unless asked (the extractor's path)", () => {
    const deck = readPptx(
      buildPptx({ slides: [{ title: "Chart", images: [{ name: "img1.png", bytes: tinyPngBytes() }] }] })
    );

    expect(deck.slides[0]?.images).toEqual([]);
    expect(deck.slides[0]?.imagesOmitted).toBe(0);
  });

  it("resolves r:embed through the slide's rels to the media part", () => {
    const deck = readPptx(
      buildPptx({ slides: [{ title: "Chart", images: [{ name: "img1.png", bytes: tinyPngBytes() }] }] }),
      { includeImages: true }
    );

    const image = deck.slides[0]?.images[0];
    expect(image?.path).toBe("ppt/media/img1.png");
    expect(image?.contentType).toBe("image/png");
    expect(image?.bytes).toEqual(tinyPngBytes());
  });

  it("counts a linked picture as an omission rather than a broken image", () => {
    const deck = readPptx(
      buildPptx({ slides: [{ title: "Linked", images: [{ name: "far.png", linked: true }] }] }),
      { includeImages: true }
    );

    expect(deck.slides[0]?.images).toEqual([]);
    expect(deck.slides[0]?.imagesOmitted).toBe(1);
  });

  it("counts a format no browser draws as an omission, and never inflates it", () => {
    const deck = readPptx(
      buildPptx({ slides: [{ title: "Vector", images: [{ name: "diagram.emf" }] }] }),
      { includeImages: true }
    );

    expect(deck.slides[0]?.images).toEqual([]);
    expect(deck.slides[0]?.imagesOmitted).toBe(1);
    expect(imageContentType("diagram.emf")).toBeUndefined();
    expect(imageContentType("photo.JPG")).toBe("image/jpeg");
  });

  it("stops at the WHOLE-DECK image ceiling, not just the per-image one", () => {
    // Each picture is comfortably inside `maxImageBytes`; together they are
    // past `maxTotalImageBytes`. This is the ceiling that decides how much of
    // an attacker's deck a browser tab holds, and a per-image cap alone is not
    // a bound on it — the later slides must come back as stated omissions.
    const image = { name: "shot.png", bytes: new Uint8Array(1_000) };
    const deck = readPptx(
      buildPptx({
        slides: [
          { title: "One", images: [{ ...image, name: "a.png" }] },
          { title: "Two", images: [{ ...image, name: "b.png" }] },
          { title: "Three", images: [{ ...image, name: "c.png" }] },
        ],
      }),
      { includeImages: true, maxImageBytes: 4_096, maxTotalImageBytes: 2_500 }
    );

    const drawn = deck.slides.reduce((sum, slide) => sum + slide.images.length, 0);
    const stated = deck.slides.reduce((sum, slide) => sum + slide.imagesOmitted, 0);
    expect(drawn).toBe(2);
    expect(stated).toBe(1);
    expect(drawn + stated).toBe(3);
  });

  it("refuses media over the image ceiling, as an omission", () => {
    const deck = readPptx(
      buildPptx({
        slides: [{ title: "Big", images: [{ name: "huge.png", bytes: new Uint8Array(4_096) }] }],
      }),
      { includeImages: true, maxImageBytes: 512 }
    );

    expect(deck.slides[0]?.images).toEqual([]);
    expect(deck.slides[0]?.imagesOmitted).toBe(1);
  });
});

describe("readPptx — bounds and damage", () => {
  it("stops on the character budget and reports the deck truncated", () => {
    const deck = readPptx(buildLargePptx(40, 4), { maxChars: 400 });

    expect(deck.truncated).toBe(true);
    // The slides it never reached are numbered and unread, not dropped: a
    // deck that silently shortened itself would misstate its own length.
    expect(deck.slides).toHaveLength(40);
    expect(deck.slides.some((slide) => slide.unread)).toBe(true);
    expect(deck.slides[0]?.title).toBe("Slide 1");
  });

  it("throws only when the container itself cannot be opened", () => {
    expect(() => readPptx(corruptPptxBytes())).toThrow();
    expect(() => readPptx(new Uint8Array())).toThrow();
  });

  it("a slide with no text at all is an empty card, not an unread one", () => {
    const deck = readPptx(buildPptx({ slides: [{ images: [{ name: "x.png" }] }] }));

    const slide = deck.slides[0];
    expect(slide?.unread).toBe(false);
    expect(slide?.title).toBeUndefined();
    expect(slide?.body).toEqual([]);
  });
});
