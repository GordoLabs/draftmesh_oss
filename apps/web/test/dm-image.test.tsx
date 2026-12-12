// @vitest-environment jsdom
//
// Component tests for DmImage (the react-markdown `img` renderer) +
// DocAssetContext — issue #73, image assets on the sync wire.
//
// Covers:
//   - External (https) and raster data: srcs pass through as plain <img>
//   - Root-absolute /help/... srcs pass through (in-app Help ships these)
//   - Document-relative src + a fetcher: resolved against the current doc,
//     fetched, and swapped in as an object URL
//   - No provider: a placeholder, and NEVER a bare relative <img src>
//   - The object URL is revoked on unmount and on a src change

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocAssetContext, ProseMarkdown } from "../src/ui/markdown-view";
import type { DocAssetContextValue } from "../src/ui/markdown-view";

// jsdom implements neither createObjectURL nor revokeObjectURL.
let minted: string[] = [];
let revoked: string[] = [];

beforeEach(() => {
  minted = [];
  revoked = [];
  let n = 0;
  // Keep the stub a constructor: Vitest's module runner calls `new URL(...)`
  // when a test imports a module after this stub is in place.
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL(_b: Blob): string {
      const url = `blob:mock/${++n}`;
      minted.push(url);
      return url;
    }
    static override revokeObjectURL(u: string): void {
      revoked.push(u);
    }
  });
});

// ONE afterEach, ordered: React's unmount effects (which revoke) run inside
// `cleanup`, so the stub must still be in place when it does. Vitest runs
// afterEach hooks LIFO, so two separate hooks would restore URL first.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderWithAssets(
  content: string,
  ctx: DocAssetContextValue | null
): ReturnType<typeof render> {
  return render(
    <DocAssetContext.Provider value={ctx}>
      <ProseMarkdown content={content} />
    </DocAssetContext.Provider>
  );
}

function imgOf(container: HTMLElement): HTMLImageElement | null {
  return container.querySelector("img");
}

// ---------------------------------------------------------------------------
// Passthrough srcs
// ---------------------------------------------------------------------------

describe("DmImage — passthrough srcs", () => {
  it("renders an https:// src unchanged, with no fetch", () => {
    const fetchAsset = vi.fn(async () => null);
    const { container } = renderWithAssets("![Logo](https://cdn.example.com/logo.png)", {
      currentDocPath: "notes/a.md",
      fetchAsset,
    });
    const img = imgOf(container);
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("https://cdn.example.com/logo.png");
    expect(fetchAsset).not.toHaveBeenCalled();
  });

  it("renders a raster data: URI unchanged (react-markdown's default transform would blank it)", () => {
    const dataUri =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";
    const { container } = renderWithAssets(`![Dot](${dataUri})`, {
      currentDocPath: "notes/a.md",
      fetchAsset: async () => null,
    });
    expect(imgOf(container)?.getAttribute("src")).toBe(dataUri);
  });

  it("BLANKS a data:image/svg+xml URI — the raster exception is raster-only", () => {
    // The other half of the rule `DATA_IMAGE_RE` now states once for both
    // surfaces (issue #170 moved it into doc-links.ts). The PM NodeView's own
    // refusal is pinned in editor/pm-image-nodeview.test.tsx; this is the
    // react-markdown side, so widening the shared regex cannot pass unnoticed
    // on the surface where a document is actually read. An inline `data:` URI
    // reaches the renderer with no door in front of it, unlike a `.svg`
    // workspace asset (#168), which is fetched and served sandboxed.
    const dataUri = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
    const { container } = renderWithAssets(`![Evil](${dataUri})`, {
      currentDocPath: "notes/a.md",
      fetchAsset: async () => null,
    });
    const img = imgOf(container);
    expect(img).not.toBeNull();
    // `defaultUrlTransform` blanks it, and React drops an empty `src` from the
    // DOM entirely — so nothing is fetched and nothing is rendered from it.
    expect(img!.getAttribute("src")).toBeNull();
    expect(img!.getAttribute("alt")).toBe("Evil");
  });

  it("renders a root-absolute /help/ src unchanged (in-app Help screenshots)", () => {
    const fetchAsset = vi.fn(async () => null);
    const { container } = renderWithAssets("![Panel](/help/history-panel.png)", {
      currentDocPath: "notes/a.md",
      fetchAsset,
    });
    expect(imgOf(container)?.getAttribute("src")).toBe("/help/history-panel.png");
    expect(fetchAsset).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Document-relative srcs with a fetcher
// ---------------------------------------------------------------------------

describe("DmImage — document-relative src with an AssetFetcher", () => {
  it("resolves against the current doc, fetches, and renders the object URL", async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const fetchAsset = vi.fn(async () => blob);
    const { container } = renderWithAssets("![Shot](shots/foo.png)", {
      currentDocPath: "product/focus-group/round-3.md",
      fetchAsset,
    });

    await waitFor(() => {
      expect(imgOf(container)?.getAttribute("src")).toBe(minted[0]);
    });
    // Resolved against the CURRENT DOC's directory, not the workspace root.
    expect(fetchAsset).toHaveBeenCalledWith("product/focus-group/shots/foo.png");
    expect(imgOf(container)?.getAttribute("alt")).toBe("Shot");
  });

  it("renders inline inside a paragraph, leaving the surrounding text intact", async () => {
    // A markdown image is INLINE content: the placeholder must be a <span>,
    // not a block element, or React logs a validateDOMNesting error and the
    // browser reflows the paragraph around it.
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a) => errors.push(a));
    try {
      const { container } = renderWithAssets("Before ![Shot](a.png) after.", {
        currentDocPath: "doc.md",
        fetchAsset: async () => null,
      });
      await waitFor(() => {
        expect(container.querySelector("[data-dm-asset-placeholder]")).not.toBeNull();
      });
      const p = container.querySelector("p");
      expect(p).not.toBeNull();
      expect(p?.querySelector("[data-dm-asset-placeholder]")?.tagName).toBe("SPAN");
      expect(p?.textContent).toContain("Before");
      expect(p?.textContent).toContain("after.");
      expect(errors).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("percent-decodes the target before resolving it (a%20b.png names 'a b.png')", async () => {
    // A markdown image target is a URI. The file on disk is `a b.png`, so that
    // — not the literal `a%20b.png` — is what must be asked for; the fetcher
    // percent-encodes each segment again when it builds the request URL.
    const blob = new Blob([new Uint8Array([1])], { type: "image/png" });
    const fetchAsset = vi.fn(async () => blob);
    const { container } = renderWithAssets("![Shot](shots/a%20b.png)", {
      currentDocPath: "product/round-3.md",
      fetchAsset,
    });

    await waitFor(() => {
      expect(imgOf(container)?.getAttribute("src")).toBe(minted[0]);
    });
    expect(fetchAsset).toHaveBeenCalledWith("product/shots/a b.png");
    expect(imgOf(container)?.getAttribute("data-dm-asset-path")).toBe("product/shots/a b.png");
  });

  it("round-trips a literal '%' in the filename", async () => {
    // react-markdown's URL normalization encodes the authored lone `%` to
    // `%25` before DmImage ever sees it, so WITHOUT the decode the request
    // goes out for a file named `100%25.png`. The decode is what puts the
    // real name back. (The malformed-escape fallback — a `%` that survives
    // normalization — is pinned directly on the helper in doc-links.test.ts.)
    const blob = new Blob([new Uint8Array([1])], { type: "image/png" });
    const fetchAsset = vi.fn(async () => blob);
    const { container } = renderWithAssets("![Shot](shots/100%.png)", {
      currentDocPath: "product/round-3.md",
      fetchAsset,
    });

    await waitFor(() => {
      expect(imgOf(container)?.getAttribute("src")).toBe(minted[0]);
    });
    expect(fetchAsset).toHaveBeenCalledWith("product/shots/100%.png");
  });

  it("renders a placeholder with alt text and filename when the fetch fails", async () => {
    const { container } = renderWithAssets("![A diagram](img/arch.png)", {
      currentDocPath: "specs/design.md",
      fetchAsset: async () => null,
    });

    await waitFor(() => {
      const ph = container.querySelector("[data-dm-asset-placeholder]");
      expect(ph?.getAttribute("data-dm-asset-state")).toBe("failed");
    });
    expect(screen.getByText("A diagram")).toBeTruthy();
    expect(screen.getByText("arch.png")).toBeTruthy();
    // No bogus request: the failed image is NOT an <img> with a relative src.
    expect(imgOf(container)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// No provider
// ---------------------------------------------------------------------------

describe("DmImage — no AssetFetcher in scope", () => {
  it("renders a placeholder, never a bare relative <img src>", () => {
    const { container } = render(<ProseMarkdown content="![Shot](shots/foo.png)" />);
    // THE invariant: a bare relative src fires a same-origin request against
    // the SPA route, which returns index.html and paints a broken image.
    expect(imgOf(container)).toBeNull();
    const ph = container.querySelector("[data-dm-asset-placeholder]");
    expect(ph).not.toBeNull();
    expect(ph?.getAttribute("data-dm-asset-state")).toBe("unavailable");
    expect(screen.getByText("Shot")).toBeTruthy();
    expect(screen.getByText("foo.png")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Object-URL lifetime
// ---------------------------------------------------------------------------

describe("DmImage — object URL lifetime", () => {
  it("revokes the object URL on unmount", async () => {
    const blob = new Blob([new Uint8Array([1])], { type: "image/png" });
    const { container, unmount } = renderWithAssets("![Shot](a.png)", {
      currentDocPath: "doc.md",
      fetchAsset: async () => blob,
    });
    await waitFor(() => {
      expect(imgOf(container)?.getAttribute("src")).toBe(minted[0]);
    });
    expect(revoked).toEqual([]);
    unmount();
    expect(revoked).toEqual([minted[0]]);
  });

  it("revokes the previous object URL when the src changes", async () => {
    const blob = new Blob([new Uint8Array([1])], { type: "image/png" });
    const ctx: DocAssetContextValue = {
      currentDocPath: "doc.md",
      fetchAsset: async () => blob,
    };
    const { container, rerender } = render(
      <DocAssetContext.Provider value={ctx}>
        <ProseMarkdown content="![Shot](a.png)" />
      </DocAssetContext.Provider>
    );
    await waitFor(() => {
      expect(imgOf(container)?.getAttribute("src")).toBe(minted[0]);
    });

    rerender(
      <DocAssetContext.Provider value={ctx}>
        <ProseMarkdown content="![Shot](b.png)" />
      </DocAssetContext.Provider>
    );
    await waitFor(() => {
      expect(minted.length).toBe(2);
    });
    expect(revoked).toContain(minted[0]);
    await waitFor(() => {
      expect(imgOf(container)?.getAttribute("src")).toBe(minted[1]);
    });
  });
});

describe("DmImage — the document's shared asset cache (issue #512)", () => {
  it("two images of one path share one fetch; unmount releases, and only dispose revokes", async () => {
    const { createDocAssetCache } = await import("../src/workspaces/asset-cache");
    const fetchAsset = vi.fn(async () => new Blob([new Uint8Array([1])], { type: "image/png" }));
    const cache = createDocAssetCache(fetchAsset);
    const { container, unmount } = renderWithAssets("![A](shots/a.png)\n\n![B](shots/a.png)\n", {
      currentDocPath: "doc.md",
      fetchAsset,
      cache,
    });
    await waitFor(() => {
      const imgs = container.querySelectorAll("img");
      expect(imgs).toHaveLength(2);
      imgs.forEach((img) => expect(img.getAttribute("src")).toBe(minted[0]));
    });
    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(fetchAsset).toHaveBeenCalledWith("shots/a.png");

    unmount();
    expect(revoked).toEqual([]);
    cache.dispose();
    expect(revoked).toEqual([minted[0]]);
  });
});
