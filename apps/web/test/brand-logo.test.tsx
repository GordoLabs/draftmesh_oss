// @vitest-environment jsdom
//
// The brand kit's logo, inline. What these tests are actually guarding is that
// the artwork stays the kit's artwork: the geometry is copied verbatim, the
// aspect ratio is derived rather than typed (the kit forbids stretching), and
// the colors reach the DOM as CSS declarations rather than SVG presentation
// attributes — `stroke="var(--dm-blue)"` is silently inert in a real browser,
// and jsdom would happily store the string, so the assertion has to read
// `el.style`, never `getAttribute`.
//
// The wordmark is 5,421 ASCII characters from the kit's
// `source/wordmark-path.txt` (5,422 bytes on disk, one of them the trailing
// newline). The test cannot read outside the repo, so it pins the length and
// the opening command instead — enough to catch a truncated or re-typed copy.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BrandLogo } from "../src/ui/brand-logo";

afterEach(cleanup);

/** `wc -c source/wordmark-path.txt` minus its trailing newline. ASCII, so bytes == .length. */
const WORDMARK_LENGTH = 5421;

function renderLogo(props: Parameters<typeof BrandLogo>[0]): SVGSVGElement {
  const { container } = render(<BrandLogo {...props} />);
  const svg = container.querySelector("svg");
  if (svg === null) throw new Error("BrandLogo rendered no <svg>");
  return svg as SVGSVGElement;
}

describe("BrandLogo", () => {
  it("renders a decorative svg for both variants", () => {
    for (const variant of ["lockup", "mark"] as const) {
      const svg = renderLogo({ variant, height: 32 });
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.getAttribute("focusable")).toBe("false");
      // Decorative and named-by-the-call-site: the kit's own role/title are
      // dropped, because an aria-hidden node with an accessible name is a
      // contradiction.
      expect(svg.getAttribute("role")).toBeNull();
      expect(svg.querySelector("title")).toBeNull();
      cleanup();
    }
  });

  it("keeps the lockup's 510:96 viewBox ratio at the requested height", () => {
    const svg = renderLogo({ variant: "lockup", height: 28 });
    expect(svg.getAttribute("viewBox")).toBe("0 0 510 96");
    expect(Number(svg.getAttribute("height"))).toBe(28);
    // 28 * 510/96 = 148.75. Emitted unrounded, so the ratio is exact.
    expect(Number(svg.getAttribute("width"))).toBeCloseTo(148.75, 10);
    expect(Number(svg.getAttribute("width")) / 28).toBeCloseTo(510 / 96, 10);
  });

  it("keeps the mark square (96:96)", () => {
    const svg = renderLogo({ variant: "mark", height: 24 });
    expect(svg.getAttribute("viewBox")).toBe("0 0 96 96");
    expect(Number(svg.getAttribute("height"))).toBe(24);
    expect(Number(svg.getAttribute("width"))).toBe(24);
  });

  it("draws only the symbol for the mark, symbol + wordmark for the lockup", () => {
    const mark = renderLogo({ variant: "mark", height: 24 });
    expect(mark.querySelectorAll("path")).toHaveLength(2);
    cleanup();

    const lockup = renderLogo({ variant: "lockup", height: 28 });
    expect(lockup.querySelectorAll("path")).toHaveLength(3);
    // The kit's own seating of the wordmark against the symbol.
    const wordmarkGroup = lockup.querySelector("g[transform]");
    expect(wordmarkGroup?.getAttribute("transform")).toBe("translate(113 72) scale(0.85)");
  });

  it("embeds the kit's wordmark path unabbreviated", () => {
    const lockup = renderLogo({ variant: "lockup", height: 28 });
    const paths = Array.from(lockup.querySelectorAll("path"));
    const wordmark = paths[paths.length - 1];
    const d = wordmark?.getAttribute("d") ?? "";
    expect(d).toHaveLength(WORDMARK_LENGTH);
    expect(d.startsWith("M54.932 -71.875")).toBe(true);
    expect(d.endsWith("Z")).toBe(true);
  });

  it("carries the kit's stroke geometry on the symbol", () => {
    const svg = renderLogo({ variant: "mark", height: 40 });
    const group = svg.querySelector("g");
    expect(group?.getAttribute("stroke-width")).toBe("10");
    expect(group?.getAttribute("stroke-linecap")).toBe("square");
    expect(group?.getAttribute("stroke-linejoin")).toBe("round");
    expect(group?.getAttribute("fill")).toBe("none");
  });

  it("paints brand tone through CSS declarations, not presentation attributes", () => {
    const svg = renderLogo({ variant: "lockup", height: 28 });
    const group = svg.querySelector("g");
    // `var()` resolves only in a declaration — a presentation attribute
    // carrying it paints nothing at all in a real browser.
    expect(group?.getAttribute("stroke")).toBeNull();
    expect((group as SVGGElement).style.stroke).toContain("--dm-blue");

    const paths = Array.from(svg.querySelectorAll("path"));
    const wordmark = paths[paths.length - 1] as SVGPathElement;
    expect(wordmark.getAttribute("fill")).toBeNull();
    expect(wordmark.style.fill).toContain("--dm-ink");
  });

  it("renders everything white in the reverse tone", () => {
    const svg = renderLogo({ variant: "lockup", height: 28, tone: "reverse" });
    const group = svg.querySelector("g") as SVGGElement;
    // jsdom preserves the authored token; a browser normalises it to rgb().
    expect(group.style.stroke).toBe("#fff");
    expect(group.style.stroke).not.toContain("--dm-blue");

    const paths = Array.from(svg.querySelectorAll("path"));
    const wordmark = paths[paths.length - 1] as SVGPathElement;
    expect(wordmark.style.fill).toBe("#fff");
    expect(wordmark.style.fill).not.toContain("--dm-ink");
  });

  it("passes className through and omits the attribute when unset", () => {
    const withClass = renderLogo({ variant: "mark", height: 24, className: "sm:hidden" });
    expect(withClass.getAttribute("class")).toBe("sm:hidden");
    cleanup();

    const without = renderLogo({ variant: "mark", height: 24 });
    expect(without.getAttribute("class")).toBeNull();
  });
});
