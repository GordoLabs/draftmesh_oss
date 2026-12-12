// Authed workspace asset fetcher — issue #73.
//
// Pure logic (URL shape + failure collapsing); no DOM needed.

import { describe, it, expect, vi } from "vitest";
import { assetReadPath, createWorkspaceAssetFetcher } from "../src/workspaces/asset-fetch";

describe("assetReadPath", () => {
  it("segment-encodes the path so / separators survive", () => {
    expect(assetReadPath("ws1", "product/focus group/a b.png")).toBe(
      "/v1/workspaces/ws1/assets/product/focus%20group/a%20b.png"
    );
  });

  it("encodes the workspace id whole", () => {
    expect(assetReadPath("a/b", "x.png")).toBe("/v1/workspaces/a%2Fb/assets/x.png");
  });
});

describe("createWorkspaceAssetFetcher", () => {
  it("returns the blob on a 2xx", async () => {
    const blob = new Blob([new Uint8Array([1])], { type: "image/png" });
    const request = vi.fn(async () => ({ ok: true, blob: async () => blob }) as unknown as Response);
    const fetcher = createWorkspaceAssetFetcher(request, "ws1");
    await expect(fetcher("a/b.png")).resolves.toBe(blob);
    expect(request).toHaveBeenCalledWith(
      "/v1/workspaces/ws1/assets/a/b.png",
      expect.objectContaining({ signal: expect.anything() })
    );
  });

  it("resolves null (never throws) on a non-2xx", async () => {
    const request = vi.fn(async () => ({ ok: false, status: 404 }) as unknown as Response);
    const fetcher = createWorkspaceAssetFetcher(request, "ws1");
    await expect(fetcher("a/b.png")).resolves.toBeNull();
  });

  it("resolves null (never rejects) on a transport failure", async () => {
    const request = vi.fn(async () => {
      throw new Error("offline");
    });
    const fetcher = createWorkspaceAssetFetcher(request, "ws1");
    await expect(fetcher("a/b.png")).resolves.toBeNull();
  });
});
