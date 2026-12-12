// asset-fetch.ts — authenticated workspace image-asset reads (issue #73).
//
// An `<img>` element can never carry the local host's bearer token (nor a
// cross-origin cloud cookie on some configurations), so a document-relative
// image is fetched through the same `DaemonRequest` closure every other
// authed read uses and handed to the renderer as an object URL. Exactly the
// pattern `doc-export.ts` established for downloads.
//
// The fetcher NEVER throws and NEVER rejects: a missing or forbidden asset
// resolves `null`, and the renderer degrades to alt text. Distinguishing
// "not found" from "not allowed" in the rendered prose would leak workspace
// structure into a document view.

import type { DaemonRequest } from "../connection/connection-store";
import type { AssetFetcher } from "../ui/doc-links";

/**
 * Build the request path for a workspace asset read. Each path segment is
 * individually percent-encoded so the `/` separators survive — identical
 * shape to `docReadPath`, different branch.
 */
export function assetReadPath(ws: string, path: string): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `/v1/workspaces/${encodedWs}/assets/${encodedPath}`;
}

/** Abort a stuck image read rather than leaving a placeholder forever. */
const ASSET_TIMEOUT_MS = 15_000;

/**
 * An `AssetFetcher` bound to one workspace over the authenticated request
 * closure. Safe to memoize on `[request, ws]` — it holds no per-image state.
 */
export function createWorkspaceAssetFetcher(request: DaemonRequest, ws: string): AssetFetcher {
  return async (workspaceRelativePath: string): Promise<Blob | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ASSET_TIMEOUT_MS);
    try {
      const res = await request(assetReadPath(ws, workspaceRelativePath), {
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.blob();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
