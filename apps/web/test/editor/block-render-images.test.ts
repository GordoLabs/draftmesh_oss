// @vitest-environment jsdom
//
// block-render.ts image handling — issue #73.
//
// `renderBlockHtml` is `renderToStaticMarkup` into `innerHTML`: hooks never
// run there, so `DmImage`'s fetch effect can't. The static override must
// therefore emit a SRCLESS <img> carrying `data-dm-asset-src` for a
// document-relative target (a bare relative src would fire a bogus
// same-origin request against the SPA route), while passthrough targets keep
// a real src.

import { describe, it, expect } from "vitest";
import { renderBlockHtml } from "../../src/editor/block-render";

function parse(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("renderBlockHtml — image srcs", () => {
  it("emits data-dm-asset-src and NO src for a document-relative target", () => {
    const host = parse(renderBlockHtml("![Shot](shots/foo.png)\n", 0));
    const img = host.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("data-dm-asset-src")).toBe("shots/foo.png");
    // THE invariant this whole indirection exists for.
    expect(img?.hasAttribute("src")).toBe(false);
    expect(img?.getAttribute("alt")).toBe("Shot");
  });

  it("emits data-dm-asset-src for an upward-relative target", () => {
    const host = parse(renderBlockHtml("![Up](../img/a.png)\n", 0));
    const img = host.querySelector("img");
    expect(img?.getAttribute("data-dm-asset-src")).toBe("../img/a.png");
    expect(img?.hasAttribute("src")).toBe(false);
  });

  it("keeps a real src for an https:// target", () => {
    const host = parse(renderBlockHtml("![Logo](https://cdn.example.com/a.png)\n", 0));
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://cdn.example.com/a.png");
    expect(img?.hasAttribute("data-dm-asset-src")).toBe(false);
  });

  it("keeps a real src for a raster data: URI", () => {
    const dataUri =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";
    const host = parse(renderBlockHtml(`![Dot](${dataUri})\n`, 0));
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe(dataUri);
    expect(img?.hasAttribute("data-dm-asset-src")).toBe(false);
  });

  it("keeps a real src for a root-absolute /help/ target", () => {
    const host = parse(renderBlockHtml("![Panel](/help/history-panel.png)\n", 0));
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/help/history-panel.png");
    expect(img?.hasAttribute("data-dm-asset-src")).toBe(false);
  });
});
