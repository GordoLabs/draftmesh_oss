// Phase 7 (p7-interfaces §6): where the host serves the web UI from.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isPackagedBuild, resolveWebDist } from "../../src/oss/web-dist.js";

// A fake module location: the packaged chunk sits at <root>/pkg/draftmesh-cli-X.mjs,
// the source module at <root>/repo/apps/daemon/src/oss/web-dist.ts.
const ROOT = path.resolve("/tmp/dm-web-dist-fixture");
const PACKAGED_URL = new URL(`file://${ROOT}/pkg/draftmesh-cli-ABC.mjs`).href;
const SOURCE_URL = new URL(`file://${ROOT}/repo/apps/daemon/src/oss/web-dist.ts`).href;

function existsOnly(...files: string[]): (p: string) => boolean {
  const set = new Set(files.map((f) => path.resolve(f)));
  return (p) => set.has(path.resolve(p));
}

describe("resolveWebDist", () => {
  it("returns a configured directory as-is, whatever exists", () => {
    const seen: string[] = [];
    const exists = (p: string): boolean => {
      seen.push(p);
      return false;
    };
    expect(resolveWebDist({ configured: "/srv/web", packaged: true, moduleUrl: PACKAGED_URL, exists })).toBe("/srv/web");
    expect(resolveWebDist({ configured: "/srv/web", packaged: false, moduleUrl: SOURCE_URL, exists })).toBe("/srv/web");
    expect(seen).toEqual([]);
  });

  it("packaged: web/ beside the chunk when it holds index.html, else null", () => {
    const dir = path.join(ROOT, "pkg", "web");
    const exists = existsOnly(path.join(dir, "index.html"));
    expect(resolveWebDist({ configured: null, packaged: true, moduleUrl: PACKAGED_URL, exists })).toBe(dir);
    expect(resolveWebDist({ configured: null, packaged: true, moduleUrl: PACKAGED_URL, exists: () => false })).toBeNull();
    // A packaged build never falls back to a repo path.
    const repoOnly = existsOnly(path.join(ROOT, "web", "dist", "index.html"));
    expect(resolveWebDist({ configured: null, packaged: true, moduleUrl: PACKAGED_URL, exists: repoOnly })).toBeNull();
  });

  it("source: apps/web/dist in the checkout when it holds index.html, else null", () => {
    const dir = path.join(ROOT, "repo", "apps", "web", "dist");
    const exists = existsOnly(path.join(dir, "index.html"));
    expect(resolveWebDist({ configured: null, packaged: false, moduleUrl: SOURCE_URL, exists })).toBe(dir);
    expect(resolveWebDist({ configured: null, packaged: false, moduleUrl: SOURCE_URL, exists: () => false })).toBeNull();
  });

  it("defaults to this module's location and the source layout under vitest", () => {
    expect(isPackagedBuild()).toBe(false);
    const here = fileURLToPath(new URL("../../../web/dist", new URL("../../src/oss/web-dist.ts", import.meta.url)));
    const exists = existsOnly(path.join(here, "index.html"));
    expect(resolveWebDist({ configured: null, exists })).toBe(path.resolve(here));
  });
});
