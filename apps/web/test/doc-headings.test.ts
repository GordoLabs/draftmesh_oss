// @vitest-environment node
//
// The guest-link section picker's heading list (STORY-004).
//
// The property that matters is NOT "finds every heading" — it is that every
// slug it offers resolves back to the section the label describes. A guest
// link scoped to the wrong section is an over-exposure bug, so the scan
// verifies each candidate by round-tripping it through the SAME
// `resolveSectionAnchor` the server projection tier uses, and drops anything
// it can't prove.

import { describe, expect, it } from "vitest";
import { resolveSectionAnchor } from "@draftmesh/contracts";
import {
  UNTITLED_HEADING_LABEL,
  enclosingHeadingSlug,
  listDocHeadings,
} from "../src/workspaces/doc-headings";

describe("listDocHeadings", () => {
  it("lists headings in document order with their levels", () => {
    const source = "# Top\n\ntext\n\n## Alpha\n\ntext\n\n### Beta\n\ntext\n";
    expect(listDocHeadings(source)).toEqual([
      { slug: "top", text: "Top", level: 1, start: 0 },
      { slug: "alpha", text: "Alpha", level: 2, start: expect.any(Number) },
      { slug: "beta", text: "Beta", level: 3, start: expect.any(Number) },
    ]);
  });

  it("disambiguates duplicate heading text the way the resolver does", () => {
    // Two "Risks" headings: the second must be `risks-1`, not a second
    // `risks` that would resolve to the FIRST section's bytes.
    const source = "## Risks\n\nfirst\n\n## Risks\n\nsecond\n";
    const headings = listDocHeadings(source);
    expect(headings.map((h) => h.slug)).toEqual(["risks", "risks-1"]);

    // The proof: each slug resolves to its own heading's offset.
    for (const heading of headings) {
      const resolved = resolveSectionAnchor(source, {
        kind: "heading",
        slug: heading.slug,
        quote: null,
      });
      expect(resolved.status).toBe("resolved");
      if (resolved.status !== "resolved") return;
      expect(resolved.start).toBe(heading.start);
    }
  });

  it("never offers a `#` line inside a fenced code block", () => {
    const source = "# Real\n\n```sh\n# not a heading\n```\n\n## Also Real\n\ntext\n";
    expect(listDocHeadings(source).map((h) => h.text)).toEqual(["Real", "Also Real"]);
  });

  it("strips inline markdown from the label but keeps the slug canonical", () => {
    const source = "## The `api` **surface**\n\ntext\n";
    const [heading] = listDocHeadings(source);
    expect(heading?.text).toBe("The api surface");
    expect(resolveSectionAnchor(source, { kind: "heading", slug: heading!.slug, quote: null }).status).toBe(
      "resolved"
    );
  });

  it("returns [] for an empty or heading-less document rather than throwing", () => {
    expect(listDocHeadings("")).toEqual([]);
    expect(listDocHeadings("Just prose, no headings at all.\n")).toEqual([]);
  });

  it("omits a heading with no slug-able characters — it could never be linked", () => {
    // github-slugger mints "" for a title with nothing to slug, and the local
    // round-trip below still passes it (an empty-slug anchor resolves to the
    // first empty-slug heading). But `tryParseSectionAnchor` rejects a
    // zero-length slug outright, so offering it puts a section in the picker
    // that the server answers with a 400. An image-only title is the
    // realistic case, not the punctuation ones.
    expect(listDocHeadings("# ![](cover.png)\n\nIntro.\n\n## Risks\n\nx\n").map((h) => h.slug)).toEqual([
      "risks",
    ]);
    expect(listDocHeadings("# ***\n\nx\n")).toEqual([]);
    expect(listDocHeadings("# ?\n\nx\n")).toEqual([]);
  });
});

describe("enclosingHeadingSlug", () => {
  it("returns the last heading at or before the offset", () => {
    const source = "# Top\n\ntext\n\n## Alpha\n\ntext here\n\n## Beta\n\nmore\n";
    const alphaStart = source.indexOf("## Alpha");
    const betaStart = source.indexOf("## Beta");

    expect(enclosingHeadingSlug(source, alphaStart)).toBe("alpha");
    expect(enclosingHeadingSlug(source, source.indexOf("text here"))).toBe("alpha");
    expect(enclosingHeadingSlug(source, betaStart)).toBe("beta");
  });

  it("returns null for an offset above the first heading — never guesses a section", () => {
    const source = "Intro prose.\n\n## Alpha\n\ntext\n";
    expect(enclosingHeadingSlug(source, 0)).toBeNull();
  });

  it("never seeds the picker with an unslug-able heading", () => {
    // `?? null` does not catch "", so before the empty-slug filter this handed
    // `initialSectionSlug: ""` to the share panel — a section scope on a slug
    // the contract rejects.
    const source = "# ![](cover.png)\n\nIntro prose.\n\n## Risks\n\nx\n";
    expect(enclosingHeadingSlug(source, source.indexOf("Intro prose."))).toBeNull();
    expect(enclosingHeadingSlug(source, source.indexOf("x\n"))).toBe("risks");
  });

  it("never walks BACK past an unslug-able heading to a section that excludes the offset", () => {
    // The trap the empty-slug filter opens if the two functions read different
    // lists: `alpha` is addressable, the image-only title is not. Contracts
    // resolves `alpha` to [0, coverStart) — a section that stops exactly where
    // this selection begins. Answering "alpha" would scope a guest link to
    // content the owner did not select, and omit what they did.
    const source = "# Alpha\n\nAlpha prose.\n\n# ![](cover.png)\n\nSelected text here.\n";
    const coverStart = source.indexOf("# ![](cover.png)");
    const selection = source.indexOf("Selected text here.");
    const alpha = resolveSectionAnchor(source, { kind: "heading", slug: "alpha", quote: null });
    // The premise, asserted rather than assumed.
    expect(alpha.status === "resolved" && alpha.end).toBe(coverStart);

    expect(enclosingHeadingSlug(source, selection)).toBeNull();
    expect(enclosingHeadingSlug(source, coverStart)).toBeNull();
    // Still correct BEFORE the unslug-able heading.
    expect(enclosingHeadingSlug(source, source.indexOf("Alpha prose."))).toBe("alpha");
    // And it is still absent from the pickable list.
    expect(listDocHeadings(source).map((h) => h.slug)).toEqual(["alpha"]);
  });

  it("still extends the previous section over a heading contracts does not treat as a boundary", () => {
    // A heading dropped for FAILING THE ROUND TRIP is a different animal from
    // an unslug-able one: contracts does not start a section there either, so
    // walking back to the previous heading is the correct answer, not a
    // mis-target. The two drop reasons must not be conflated.
    //
    // The document matters. A heading inside a FENCE never reaches the round
    // trip at all — the fence gate discards the line first — so it would pin
    // nothing. A heading inside an HTML comment is the case that actually
    // exercises this branch: it is unfenced, it matches the ATX pattern, and
    // its slug is non-null, so only the round-trip gate can reject it.
    const source = "# Alpha\n\nprose\n\n<!--\n## Hidden\n-->\n\nAfter the comment.\n";
    expect(listDocHeadings(source).map((h) => h.slug)).toEqual(["alpha"]);
    const after = source.indexOf("After the comment.");
    expect(enclosingHeadingSlug(source, after)).toBe("alpha");
    // The premise: contracts really does extend Alpha's section over it.
    const alpha = resolveSectionAnchor(source, { kind: "heading", slug: "alpha", quote: null });
    expect(alpha.status === "resolved" && alpha.end > after).toBe(true);

    // The fenced variant, kept as the cheaper sibling — it proves the fence
    // gate, not the round trip.
    const fenced = "# Alpha\n\n```\n# Not A Heading\n```\n\nAfter the fence.\n";
    expect(listDocHeadings(fenced).map((h) => h.slug)).toEqual(["alpha"]);
    expect(enclosingHeadingSlug(fenced, fenced.indexOf("After the fence."))).toBe("alpha");
  });

  it("recovers a containing section when the unslug-able heading is nested", () => {
    // `resolveSectionAnchor` ends a section at the next heading of level <=
    // its own, so a DEEPER unslug-able heading sits inside its ancestor's
    // section — `alpha` here contains the selection and is a fine answer.
    // Walking back to the nearest STRICTLY-shallower boundary recovers it
    // instead of falling to the whole-document default (#118).
    const source =
      "# Alpha\n\nAlpha prose.\n\n## ![](cover.png)\n\nSelected text here.\n\n# Beta\n\nx\n";
    const selection = source.indexOf("Selected text here.");
    const alpha = resolveSectionAnchor(source, { kind: "heading", slug: "alpha", quote: null });
    // The premise: alpha's section really does contain the selection.
    expect(alpha.status === "resolved" && alpha.end > selection).toBe(true);
    expect(enclosingHeadingSlug(source, selection)).toBe("alpha");
  });

  it("does NOT walk back to a strictly-shallower SIBLING whose section excludes the offset", () => {
    // The fb0d0317 guard, restated for the nested fix: a shallower heading only
    // qualifies when it ENCLOSES the offset. Here the unslug-able heading is a
    // top-level sibling of `# Alpha`, not nested inside it — alpha's section
    // ends before the selection, so the answer stays the whole-document default.
    const source = "# Alpha\n\nAlpha prose.\n\n# ![](cover.png)\n\nSelected text here.\n";
    const selection = source.indexOf("Selected text here.");
    expect(enclosingHeadingSlug(source, selection)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #161 — the picker stops omitting setext / blockquoted / list-nested
// headings, and the seeding walk learns that a section can now end at a
// container boundary.
// ---------------------------------------------------------------------------

const NESTED_DOC = [
  "# Doc",
  "",
  "Setext Section",
  "---",
  "",
  "setext body",
  "",
  "> ## Quoted Heading",
  "> quoted body",
  "",
  "after the quote",
  "",
].join("\n");

describe("listDocHeadings — widened shapes (#161)", () => {
  it("offers setext and blockquoted headings alongside ATX ones", () => {
    const headings = listDocHeadings(NESTED_DOC);
    expect(headings.map((h) => [h.slug, h.text, h.level])).toEqual([
      ["doc", "Doc", 1],
      ["setext-section", "Setext Section", 2],
      ["quoted-heading", "Quoted Heading", 2],
    ]);
  });

  it("every offered slug still round-trips to its own heading", () => {
    for (const heading of listDocHeadings(NESTED_DOC)) {
      const resolved = resolveSectionAnchor(NESTED_DOC, {
        kind: "heading",
        slug: heading.slug,
        quote: null,
      });
      expect(resolved.status).toBe("resolved");
      if (resolved.status !== "resolved") continue;
      expect(resolved.start).toBe(heading.start);
    }
  });

  it("offers a list-nested heading too", () => {
    const source = "# Doc\n\n- ## Listed Heading\n  listed body\n\nafter\n";
    expect(listDocHeadings(source).map((h) => h.slug)).toEqual(["doc", "listed-heading"]);
  });
});

describe("enclosingHeadingSlug — container boundaries (#161)", () => {
  it("seeds a selection INSIDE a blockquote with the blockquoted heading", () => {
    const selection = NESTED_DOC.indexOf("quoted body");
    expect(enclosingHeadingSlug(NESTED_DOC, selection)).toBe("quoted-heading");
  });

  it("does NOT seed a selection AFTER the blockquote with the blockquoted heading", () => {
    // The container-extent consequence: `> ## Quoted Heading` is the last
    // boundary at or before this offset, but its section ended at the
    // blockquote. Answering it would scope a link to a region the user is not
    // in. The honest answer is the enclosing top-level section.
    const selection = NESTED_DOC.indexOf("after the quote");
    expect(enclosingHeadingSlug(NESTED_DOC, selection)).toBe("setext-section");
  });

  it("seeds prose under a setext heading with that setext heading", () => {
    const selection = NESTED_DOC.indexOf("setext body");
    expect(enclosingHeadingSlug(NESTED_DOC, selection)).toBe("setext-section");
  });

  it("still seeds a caret parked at the very END of the buffer", () => {
    // Adversarial-verify regression. Swapping "last boundary at or before" for
    // containment made `offset === source.length` — Ctrl-End, or a click past
    // the last line — belong to no section at all, so "Share this section…"
    // silently fell back to WHOLE-DOCUMENT scope for the commonest caret
    // position there is. Ends are exclusive; the probe is clamped instead.
    const source = "# Alpha\nbody\n\n## Beta\nmore\n";
    expect(enclosingHeadingSlug(source, source.length)).toBe("beta");
    expect(enclosingHeadingSlug(source, source.length + 10)).toBe("beta");
    expect(enclosingHeadingSlug(NESTED_DOC, NESTED_DOC.length)).toBe("setext-section");
  });
});

// ---------------------------------------------------------------------------
// Issue #230 — the picker's LABEL is display text; its slug is untouched.
//
// The Section picker (share-panel.tsx, agent-activity-section.tsx) renders
// `DocHeading.text` into an `<option>`. Before this, a heading carrying a glued
// marker put the marker's raw JSON envelope — author and comment body — into
// that dropdown. The slug it offers must not move at the same time: it is the
// wire value a guest link is minted from.
// ---------------------------------------------------------------------------

const PICKER_MARKER =
  '<!-- @draftmesh{"v":1,"type":"comment","id":"m1","author":"Mallory Vex","text":"BUDGET_SECRET 4.2M"} -->';

const PICKER_DOC = [
  `# Product Spec ${PICKER_MARKER}`,
  "",
  "intro",
  "",
  `## Scope of work ${PICKER_MARKER}`,
  "",
  "body",
  "",
  "## Appendix",
  "",
  "tail",
  "",
].join("\n");

describe("listDocHeadings — glued heading markers (#230)", () => {
  it("labels each option with the display text, not the slug text", () => {
    expect(listDocHeadings(PICKER_DOC).map((h) => h.text)).toEqual([
      "Product Spec",
      "Scope of work",
      "Appendix",
    ]);
  });

  it("puts no marker author, body or envelope in any label", () => {
    const labels = listDocHeadings(PICKER_DOC)
      .map((h) => h.text)
      .join("\n");
    for (const leak of ["Mallory Vex", "BUDGET_SECRET", "@draftmesh", "<!--"]) {
      expect(labels).not.toContain(leak);
    }
  });

  it("keeps the WIRE slug exactly as it was — the label moved, the link did not", () => {
    const scoped = listDocHeadings(PICKER_DOC).find((h) => h.text === "Scope of work");
    expect(scoped?.slug).toBe(
      "scope-of-work----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---"
    );
    // And it still resolves to its own section.
    expect(enclosingHeadingSlug(PICKER_DOC, PICKER_DOC.indexOf("body"))).toBe(scoped?.slug);
  });

  it("names a heading that is NOTHING but a marker rather than offering a blank option", () => {
    const source = `# Real Title\n\nintro\n\n## ${PICKER_MARKER}\n\nbody\n`;
    const headings = listDocHeadings(source);
    expect(headings.map((h) => h.text)).toEqual(["Real Title", UNTITLED_HEADING_LABEL]);
    // Still addressable — the marker bytes gave it a non-empty slug.
    expect(headings[1]?.slug).not.toBe("");
  });
});
