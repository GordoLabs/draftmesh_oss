// @vitest-environment jsdom
//
// Issue #170 part 1, live half: the `image` NodeView (pm-image.ts) — the thing
// that turns `![alt](shots/foo.png)` into an actual picture in Editing and
// Suggesting instead of the raw bytes a locked opaque island used to show.
//
// Three claims are pinned here, in order of how badly getting them wrong would
// hurt:
//
//  1. It uses the SAME AssetFetcher + src classification the read surfaces use,
//     and NEVER emits a bare relative `<img src>` (that fires a same-origin
//     request against the SPA route and paints a broken image).
//  2. It does not widen the src policy. `dmUrlTransform` deliberately refuses
//     `data:image/svg+xml`; a document must not become able to render one
//     merely because it was opened in Editing rather than Viewing.
//  3. It revokes the object URLs it mints.
//
// jsdom setup follows pm-suggestion-decor.test.tsx / marker-chip-pm-node.test.tsx.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRef } from "react";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import type { PmImageAssets } from "../../src/editor/pm/pm-image";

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

/** jsdom implements neither createObjectURL nor revokeObjectURL. */
const created: string[] = [];
const revoked: string[] = [];
let urlCounter = 0;

beforeEach(() => {
  created.length = 0;
  revoked.length = 0;
  urlCounter = 0;
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:test/${++urlCounter}`;
    created.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
});

afterEach(cleanup);

// prosemirror-view >= 1.42.6 puts an `<img class="ProseMirror-separator">`
// before an inline atom at the start of a block on Safari and Firefox, and
// jsdom's `navigator.vendor` reads as Safari. That dummy carries no src; the
// assertions below are about the NodeView's own image, so they skip it.
const CONTENT_IMG = "img:not(.ProseMirror-separator)";

/** A fetcher that resolves a one-byte blob for every path, recording what it was asked for. */
function recordingFetcher(currentDocPath: string): { assets: PmImageAssets; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    assets: {
      currentDocPath,
      fetchAsset: async (p: string) => {
        asked.push(p);
        return new Blob(["x"]);
      },
    },
  };
}

async function mount(source: string, assets: PmImageAssets | null): Promise<HTMLElement> {
  const { container } = await act(async () => render(<PmEditor source={source} assets={assets} />));
  // Let the NodeView's fire-and-forget fetch settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function imageWrapper(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>("[data-dm-image]");
  if (el === null) throw new Error("no image NodeView rendered");
  return el;
}

describe("pm image NodeView: workspace assets", () => {
  it("resolves a document-relative src against the current doc and renders the fetched blob", async () => {
    const { assets, asked } = recordingFetcher("guides/intro.md");
    const container = await mount("See ![Logo](../img/logo.png) here.\n", assets);

    expect(asked).toEqual(["img/logo.png"]);
    const img = imageWrapper(container).querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("blob:test/1");
    expect(img!.getAttribute("alt")).toBe("Logo");
    expect(img!.getAttribute("data-dm-asset-path")).toBe("img/logo.png");
    expect(img!.getAttribute("data-dm-asset-state")).toBe("loaded");
  });

  it("percent-decodes the authored target BEFORE resolving, so `a%20b.png` names `a b.png`", async () => {
    const { assets, asked } = recordingFetcher("notes/x.md");
    await mount("![shot](shots/a%20b.png)\n", assets);
    expect(asked).toEqual(["notes/shots/a b.png"]);
  });

  it("carries the markdown title through to the rendered img", async () => {
    const { assets } = recordingFetcher("x.md");
    const container = await mount('![Alt](a.png "A title")\n', assets);
    expect(imageWrapper(container).querySelector("img")!.getAttribute("title")).toBe("A title");
  });

  it("shows an alt-text placeholder while the fetch is in flight, never a bare relative src", async () => {
    let release!: (blob: Blob | null) => void;
    const assets: PmImageAssets = {
      currentDocPath: "x.md",
      fetchAsset: () => new Promise<Blob | null>((resolve) => (release = resolve)),
    };
    const { container } = await act(async () =>
      render(<PmEditor source="![Logo](logo.png)\n" assets={assets} />)
    );

    const placeholder = container.querySelector("[data-dm-asset-placeholder]");
    expect(placeholder).not.toBeNull();
    expect(placeholder!.getAttribute("data-dm-asset-state")).toBe("loading");
    expect(placeholder!.textContent).toBe("Logo");
    expect(container.querySelector(CONTENT_IMG)).toBeNull();

    await act(async () => {
      release(new Blob(["x"]));
      await Promise.resolve();
    });
    expect(container.querySelector(CONTENT_IMG)!.getAttribute("src")).toBe("blob:test/1");
  });

  it("a failed fetch degrades to an honest broken-image state, with the alt text and the filename", async () => {
    const assets: PmImageAssets = { currentDocPath: "x.md", fetchAsset: async () => null };
    const container = await mount("![Logo](img/logo.png)\n", assets);

    const placeholder = imageWrapper(container).querySelector("[data-dm-asset-placeholder]");
    expect(placeholder).not.toBeNull();
    expect(placeholder!.getAttribute("data-dm-asset-state")).toBe("failed");
    expect(placeholder!.textContent).toContain("Logo");
    expect(placeholder!.textContent).toContain("logo.png");
    expect(container.querySelector(CONTENT_IMG)).toBeNull();
  });

  it("a THROWING fetcher is a failure, not a crash", async () => {
    const assets: PmImageAssets = {
      currentDocPath: "x.md",
      fetchAsset: async () => {
        throw new Error("transport exploded");
      },
    };
    const container = await mount("![Logo](img/logo.png)\n", assets);
    expect(
      imageWrapper(container).querySelector("[data-dm-asset-placeholder]")!.getAttribute("data-dm-asset-state")
    ).toBe("failed");
  });

  it("with NO asset config the image is 'unavailable' — never a bare relative <img src>", async () => {
    const container = await mount("![Logo](img/logo.png)\n", null);

    const placeholder = imageWrapper(container).querySelector("[data-dm-asset-placeholder]");
    expect(placeholder!.getAttribute("data-dm-asset-state")).toBe("unavailable");
    expect(container.querySelector(CONTENT_IMG)).toBeNull();
  });

  it("revokes the object URL it minted when the editor unmounts", async () => {
    const { assets } = recordingFetcher("x.md");
    const { unmount } = await act(async () => render(<PmEditor source="![L](a.png)\n" assets={assets} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(created).toEqual(["blob:test/1"]);
    expect(revoked).toEqual([]);

    await act(async () => {
      unmount();
    });
    expect(revoked).toEqual(["blob:test/1"]);
  });
});

describe("pm image NodeView: src policy is not widened", () => {
  it("renders http(s), protocol-relative and root-absolute srcs straight through, unfetched", async () => {
    const { assets, asked } = recordingFetcher("x.md");
    for (const src of ["https://example.com/x.png", "//cdn.example/x.png", "/help/x.png"]) {
      const container = await mount(`![p](${src})\n`, assets);
      const img = imageWrapper(container).querySelector("img");
      expect(img, src).not.toBeNull();
      expect(img!.getAttribute("src")).toBe(src);
      cleanup();
    }
    expect(asked).toEqual([]);
  });

  it("renders a RASTER data: URI (the one exception dmUrlTransform allows)", async () => {
    const container = await mount("![dot](data:image/png;base64,iVBORw0KGgo=)\n", null);
    const img = imageWrapper(container).querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("REFUSES data:image/svg+xml — exactly as dmUrlTransform does on the read surfaces", async () => {
    // #168 widened the WORKSPACE ASSET class to `.svg` (fetched through a door
    // that sandboxes the response). An inline `data:` URI has no door in front
    // of it, so it stays refused — and must not become renderable just because
    // the document was opened in Editing rather than Viewing.
    const container = await mount("![x](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)\n", null);
    expect(container.querySelector(CONTENT_IMG)).toBeNull();
    expect(
      imageWrapper(container).querySelector("[data-dm-asset-placeholder]")!.getAttribute("data-dm-asset-state")
    ).toBe("failed");
  });

  it("REFUSES an exotic scheme rather than emitting it as a live src", async () => {
    const container = await mount("![x](mailto:someone@example.com)\n", null);
    expect(container.querySelector(CONTENT_IMG)).toBeNull();
    expect(imageWrapper(container).querySelector("[data-dm-asset-placeholder]")).not.toBeNull();
  });

  it("a percent-encoded scheme stays on the ASSET branch (it is a workspace path, not a remote request)", async () => {
    // `hasUrlScheme` matches a literal `scheme:` and `%` is not in the scheme
    // charset, so this classifies as an asset — decoding before classifying
    // would turn it into a live remote <img src> out of a workspace document.
    const { assets, asked } = recordingFetcher("x.md");
    const container = await mount("![x](https%3A//evil.example/x.png)\n", assets);
    expect(asked).toEqual(["https:/evil.example/x.png"]);
    expect(imageWrapper(container).querySelector("img")!.getAttribute("src")).toBe("blob:test/1");
  });
});

describe("pm image NodeView: read-only atom", () => {
  it("is contenteditable=false and carries the alt as its accessible name", async () => {
    const container = await mount("![A logo](a.png)\n", null);
    const wrapper = imageWrapper(container);
    expect(wrapper.getAttribute("contenteditable")).toBe("false");
    expect(wrapper.getAttribute("aria-label")).toBe("A logo");
  });
});

describe("pm image NodeView: a refused src is named, not dumped", () => {
  it("does not print a whole data: payload into the paragraph", async () => {
    // A refused passthrough reaches the placeholder WHOLE — there is no path
    // segment to take. For a `data:` URI the trailing "/" segment is the
    // entire base64 body, so without a cap an inline SVG paints its own
    // encoded bytes into the prose as text.
    const payload = "A".repeat(4000);
    const src = `data:image/svg+xml;base64,${payload}`;
    const container = await mount(`![x](${src})\n`, null);

    const placeholder = imageWrapper(container).querySelector("[data-dm-asset-placeholder]");
    expect(placeholder).not.toBeNull();
    expect(placeholder!.getAttribute("data-dm-asset-state")).toBe("failed");
    expect(placeholder!.textContent!.length).toBeLessThan(100);
    expect(placeholder!.textContent).not.toContain(payload);
    // The alt still names the thing for a reader and for assistive tech.
    expect(placeholder!.querySelector(".dm-asset-alt")!.textContent).toBe("x");
  });

  it("still shows a real filename in full", async () => {
    const { assets } = recordingFetcher("x.md");
    const failing: PmImageAssets = { ...assets, fetchAsset: async () => null };
    const container = await mount("![x](shots/a-perfectly-ordinary-name.png)\n", failing);
    expect(imageWrapper(container).querySelector(".dm-asset-filename")!.textContent).toBe(
      "a-perfectly-ordinary-name.png"
    );
  });
});

describe("pm image NodeView: re-projection and mode round trips", () => {
  /**
   * The editor stays mounted across a source change (an adopt, a save, a
   * Viewing -> Editing -> Viewing round trip that re-seeds the same buffer):
   * the re-projection effect replaces the whole doc in one transaction rather
   * than remounting. These pin that an image survives that intact — exactly
   * one NodeView in the DOM, and no object URL left un-revoked behind it.
   */

  async function mountWithSource(
    source: string,
    assets: PmImageAssets
  ): Promise<{ container: HTMLElement; rerender: (next: string) => Promise<void>; unmount: () => void }> {
    const ref = createRef<PmEditorHandle>();
    const view = await act(async () => render(<PmEditor ref={ref} source={source} assets={assets} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    return {
      container: view.container,
      rerender: async (next: string) => {
        // #1461 U5.5: `source` is mount-only; a re-projection is an adopt.
        await act(async () => ref.current!.adopt(next));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
      },
      unmount: view.unmount,
    };
  }

  it("a source change that keeps the image leaves exactly one of it, and leaks no object URL", async () => {
    const { assets } = recordingFetcher("x.md");
    const { container, rerender, unmount } = await mountWithSource(
      "See ![Logo](a.png) here.\n",
      assets
    );
    expect(container.querySelectorAll("[data-dm-image]")).toHaveLength(1);

    await rerender("See ![Logo](a.png) there instead.\n");
    expect(container.querySelectorAll("[data-dm-image]")).toHaveLength(1);
    expect(container.querySelectorAll(CONTENT_IMG)).toHaveLength(1);

    await act(async () => {
      unmount();
    });
    // Whatever was minted across both projections is revoked — no leak from
    // the view PM discarded, and none from the one that replaced it.
    expect(revoked.slice().sort()).toEqual(created.slice().sort());
  });

  it("a source change that REMOVES the image removes its NodeView too", async () => {
    const { assets } = recordingFetcher("x.md");
    const { container, rerender, unmount } = await mountWithSource(
      "See ![Logo](a.png) here.\n",
      assets
    );
    expect(container.querySelectorAll("[data-dm-image]")).toHaveLength(1);

    await rerender("See nothing here.\n");
    expect(container.querySelectorAll("[data-dm-image]")).toHaveLength(0);
    expect(revoked.slice().sort()).toEqual(created.slice().sort());

    await act(async () => {
      unmount();
    });
  });
});

describe("pm image NodeView: the document's shared asset cache (issue #512)", () => {
  it("paints synchronously from a URL another surface already holds, and releases (not revokes) on destroy", async () => {
    const { createDocAssetCache } = await import("../../src/workspaces/asset-cache");
    const fetchAsset = vi.fn(async () => new Blob(["x"]));
    const cache = createDocAssetCache(fetchAsset);
    // Another surface (a CM6 widget, DmImage) already leased this image.
    const other = cache.acquire("logo.png");
    await other.ready;
    expect(created).toEqual(["blob:test/1"]);

    const { container, unmount } = await act(async () =>
      render(<PmEditor source="![Logo](logo.png)\n" assets={{ currentDocPath: "x.md", fetchAsset, cache }} />)
    );
    // No settle: the cached URL is there on construction, no loading placeholder.
    expect(container.querySelector("[data-dm-asset-placeholder]")).toBeNull();
    expect(container.querySelector(CONTENT_IMG)!.getAttribute("src")).toBe("blob:test/1");
    expect(fetchAsset).toHaveBeenCalledTimes(1);

    unmount();
    // The cache owns the URL; the other lease still displays it.
    expect(revoked).toEqual([]);
    cache.dispose();
    expect(revoked).toEqual(["blob:test/1"]);
  });
});
