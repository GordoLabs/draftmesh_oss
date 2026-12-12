// @vitest-environment jsdom
//
// Issue #512: the per-document object-URL cache shared by DmImage and the PM
// image NodeView (workspaces/asset-cache.ts). The surfaces' own use of it is
// covered by their tests (pm-image-nodeview); #1460 U4 cut the CM6 widget
// cases along with the rendered CodeMirror surface.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createDocAssetCache } from "../src/workspaces/asset-cache";

let minted: string[] = [];
let revoked: string[] = [];

beforeEach(() => {
  minted = [];
  revoked = [];
  let n = 0;
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: (_b: Blob) => {
      const url = `blob:mock/${++n}`;
      minted.push(url);
      return url;
    },
    revokeObjectURL: (u: string) => {
      revoked.push(u);
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

const png = (): Blob => new Blob([new Uint8Array([1])], { type: "image/png" });

describe("createDocAssetCache", () => {
  it("coalesces two acquires of one path into one fetch and one URL", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const a = cache.acquire("shots/a.png");
    const b = cache.acquire("shots/a.png");
    expect(a.url).toBeNull();
    const [ua, ub] = await Promise.all([a.ready, b.ready]);
    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(ua).toBe(minted[0]);
    expect(ub).toBe(minted[0]);
    expect(minted).toHaveLength(1);
  });

  it("hands a cached URL out synchronously on the next acquire", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const first = cache.acquire("shots/a.png");
    await first.ready;
    first.release();
    const again = cache.acquire("shots/a.png");
    expect(again.url).toBe(minted[0]);
    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(revoked).toEqual([]);
  });

  it("revokes every URL on dispose (the doc-close point) and is restartable", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const a = cache.acquire("a.png");
    const b = cache.acquire("b.png");
    await Promise.all([a.ready, b.ready]);
    cache.dispose();
    expect([...revoked].sort()).toEqual([...minted].sort());
    // A lease released after dispose is a no-op, not a double revoke.
    a.release();
    expect(revoked).toHaveLength(2);
    // StrictMode reuses the instance after a cleanup: it must still work.
    const c = cache.acquire("a.png");
    expect(c.url).toBeNull();
    expect(await c.ready).toBe(minted[2]);
    expect(fetchAsset).toHaveBeenCalledTimes(3);
  });

  it("discards a fetch that lands after dispose instead of leaking its URL", async () => {
    let resolve: ((b: Blob) => void) | null = null;
    const cache = createDocAssetCache(
      () => new Promise<Blob | null>((r) => {
        resolve = r;
      })
    );
    const lease = cache.acquire("a.png");
    cache.dispose();
    resolve!(png());
    expect(await lease.ready).toBeNull();
    expect(minted).toEqual([]);
  });

  it("does not cache a failed read — the next acquire retries", async () => {
    const fetchAsset = vi.fn(async () => null as Blob | null);
    const cache = createDocAssetCache(fetchAsset);
    expect(await cache.acquire("a.png").ready).toBeNull();
    fetchAsset.mockResolvedValueOnce(png());
    const retry = cache.acquire("a.png");
    expect(await retry.ready).toBe(minted[0]);
    expect(fetchAsset).toHaveBeenCalledTimes(2);
  });

  it("evicts (and revokes) only UNREFERENCED entries past the idle cap", async () => {
    const cache = createDocAssetCache(async () => png(), { maxIdle: 1 });
    const held = cache.acquire("held.png");
    const x = cache.acquire("x.png");
    const y = cache.acquire("y.png");
    await Promise.all([held.ready, x.ready, y.ready]);
    const [heldUrl, xUrl] = minted;
    x.release();
    expect(revoked).toEqual([]); // one idle entry is within the cap
    y.release();
    expect(revoked).toEqual([xUrl]); // the oldest idle entry goes
    expect(revoked).not.toContain(heldUrl);
    expect(cache.acquire("held.png").url).toBe(heldUrl);
  });
});

describe("invalidate: the open document refreshed (round-1 verify F3)", () => {
  // The document refreshed, and an image may have been
  // overwritten at the same path. `invalidate` must stop the cache handing
  // those bytes out again, without revoking a URL that is still on screen.
  it("invalidate drops idle entries, so the next acquire reads fresh bytes", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const first = cache.acquire("a.png");
    await first.ready;
    first.release();

    cache.invalidate();
    expect(revoked).toEqual([minted[0]]);
    const again = cache.acquire("a.png");
    expect(again.url).toBeNull();
    expect(await again.ready).toBe(minted[1]);
    expect(fetchAsset).toHaveBeenCalledTimes(2);
  });

  it("invalidate leaves a LEASED URL to its holder but never shares it again", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const onScreen = cache.acquire("a.png");
    await onScreen.ready;

    cache.invalidate();
    expect(revoked).toEqual([]); // still painted by its holder

    // A rebuilt surface asks while the old one still holds its lease.
    const rebuilt = cache.acquire("a.png");
    expect(rebuilt.url).toBeNull();
    expect(await rebuilt.ready).toBe(minted[1]);
    expect(fetchAsset).toHaveBeenCalledTimes(2);

    // The old holder lets go: its (stale) URL is revoked, the fresh one kept.
    onScreen.release();
    expect(revoked).toEqual([minted[0]]);
    rebuilt.release();
    const third = cache.acquire("a.png");
    expect(third.url).toBe(minted[1]);
    expect(fetchAsset).toHaveBeenCalledTimes(2);

    cache.dispose();
    expect(revoked).toEqual([minted[0], minted[1]]);
  });

  it("a leased entry invalidated and then released is dropped, not kept idle", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const lease = cache.acquire("a.png");
    await lease.ready;
    cache.invalidate();
    lease.release();
    expect(revoked).toEqual([minted[0]]);
    const again = cache.acquire("a.png");
    expect(again.url).toBeNull();
    await again.ready;
    expect(fetchAsset).toHaveBeenCalledTimes(2);
  });

  it("dispose revokes a retired entry still held when the document closes", async () => {
    const fetchAsset = vi.fn(async () => png());
    const cache = createDocAssetCache(fetchAsset);
    const held = cache.acquire("a.png");
    await held.ready;
    cache.invalidate();
    const fresh = cache.acquire("a.png");
    await fresh.ready;
    cache.dispose();
    expect(revoked.sort()).toEqual([minted[0], minted[1]].sort());
    held.release(); // after dispose: nothing left to revoke twice
    expect(revoked).toHaveLength(2);
  });
});
