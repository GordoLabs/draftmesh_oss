// The package smoke end to end (Phase 7, p7-interfaces §2): pack the built
// apps/daemon/dist, then run scripts/npm-package-smoke.mjs on that tarball:
// offline install into an empty prefix, npx, help, init, `draftmesh start` in
// an empty folder, a saved document on disk, `agent add` + an MCP client, the
// CLI over /v1, a login that stays local, PDF export and a clean shutdown.
//
// Docker-free but slow and build-dependent, so it is opt-in:
//   pnpm build:package
//   DRAFTMESH_PACKAGE_SMOKE=1 npx vitest run apps/daemon/test/package-smoke.integration.test.ts
//
// The channel follows the built version's shape (X.Y.Z-dev.N.g<sha7> → dev,
// else latest), and --commit is passed only when the build stamped a gitHead
// (build.mjs stamps one for a clean tree or DRAFTMESH_BUILD_COMMIT).

import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(packageRoot, "..", "..");
const distDir = join(packageRoot, "dist");
const DEV_VERSION = /^\d+\.\d+\.\d+-dev\.\d+\.g[0-9a-f]{7}$/u;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function exec(file: string, args: string[], opts: { cwd: string; timeout?: number }): Promise<Run> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd: opts.cwd, timeout: opts.timeout ?? 120_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.env.DRAFTMESH_PACKAGE_SMOKE !== "1")("the packed draftmesh package, smoke-tested as a new user gets it", () => {
  it(
    "packs apps/daemon/dist and the smoke passes every check",
    async () => {
      if (!existsSync(join(distDir, "package.json"))) throw new Error("apps/daemon/dist/package.json is missing: run pnpm build:package first");
      const dest = mkdtempSync(join(os.tmpdir(), "dm-pkg-smoke-"));
      scratch.push(dest);
      const packed = await exec("npm", ["pack", distDir, "--pack-destination", dest], { cwd: repoRoot });
      expect(packed.code, packed.stderr).toBe(0);
      const tgz = readdirSync(dest).find((name) => name.endsWith(".tgz"));
      expect(tgz).toBeDefined();
      const tgzPath = join(dest, tgz!);

      // The version and commit come from the manifest inside the tarball, not the source tree.
      const shown = await exec("tar", ["-xzOf", tgzPath, "package/package.json"], { cwd: dest });
      expect(shown.code, shown.stderr).toBe(0);
      const manifest = JSON.parse(shown.stdout) as { version: string; gitHead?: string };
      const channel = DEV_VERSION.test(manifest.version) ? "dev" : "latest";
      const commit = typeof manifest.gitHead === "string" && /^[0-9a-f]{40}$/u.test(manifest.gitHead) ? manifest.gitHead : undefined;

      const smoke = await exec(
        process.execPath,
        [
          join(repoRoot, "scripts", "npm-package-smoke.mjs"),
          "--version",
          manifest.version,
          ...(commit !== undefined ? ["--commit", commit] : []),
          "--channel",
          channel,
          "--tgz",
          tgzPath,
        ],
        { cwd: repoRoot, timeout: 590_000 },
      );
      const failed = smoke.stdout.split("\n").filter((line) => line.startsWith("FAIL"));
      expect(failed, smoke.stderr).toEqual([]);
      expect(smoke.code, smoke.stderr).toBe(0);
      expect(smoke.stdout).toContain("smoke: all checks passed");
      expect(smoke.stdout).not.toMatch(/dm_(?:agt|pat)_[A-Za-z0-9_-]{8,}/u);
    },
    600_000,
  );
});
