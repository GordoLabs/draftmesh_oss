// ---------------------------------------------------------------------------
// Where the web UI (the SPA bundle) is served from (Phase 7, p7-interfaces §6).
//
// - configured (server.webDist, already absolute): returned as-is.
// - packaged build: `web/` beside the bundled chunk (the published package
//   copies apps/web/dist there), when it holds an index.html.
// - source run: apps/web/dist in this checkout, when it holds an index.html.
// ---------------------------------------------------------------------------

import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Injected as `true` by the package bundle (apps/daemon/package-bundle.mjs).
 * Declared rather than imported: it does not exist in a source run, which is
 * why every read goes through `typeof`.
 */
declare const __DRAFTMESH_PACKAGED__: boolean | undefined;

export function isPackagedBuild(): boolean {
  return typeof __DRAFTMESH_PACKAGED__ !== "undefined" && __DRAFTMESH_PACKAGED__ === true;
}

/** The SPA directory to serve, or null when none is available. */
export function resolveWebDist(opts: {
  configured: string | null;
  packaged?: boolean;
  moduleUrl?: string;
  exists?: (p: string) => boolean;
}): string | null {
  if (opts.configured !== null) return opts.configured;
  const exists = opts.exists ?? existsSync;
  const base = opts.moduleUrl ?? import.meta.url;
  const packaged = opts.packaged ?? isPackagedBuild();
  // path.resolve drops the URL's trailing slash.
  const dir = path.resolve(
    packaged ? fileURLToPath(new URL("./web/", base)) : fileURLToPath(new URL("../../../web/dist/", base)),
  );
  return exists(path.join(dir, "index.html")) ? dir : null;
}
