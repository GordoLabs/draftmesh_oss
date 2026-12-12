// The package bundle (p7-interfaces §5.2) runs a real esbuild into a temp dir;
// Docker-free. The graph check's violations are printed, not asserted: pkg-lazy
// owns making that list empty.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HOST_INPUT_PATTERN, checkPackageGraph, formatViolation } from "../bundle-graph.mjs";
import { bundlePackage } from "../package-bundle.mjs";
import { OPTIONAL_PACKAGES, OPTIONAL_PACKAGE_NAMES, installHint, peerDependencyRanges } from "../optional-packages.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const temps: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dm-pkg-bundle-"));
  temps.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(temps.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("bundlePackage", () => {
  it(
    "bundles the CLI with its command chunks, the version defined, and every optional package external",
    async () => {
      const outdir = path.join(await tempDir(), "out");
      const result = await bundlePackage({ outdir, version: "0.0.0-test", commit: null, failOnWarnings: false });

      expect(result.cliEntry.endsWith("draftmesh-cli.mjs")).toBe(true);
      expect(path.isAbsolute(result.cliEntry)).toBe(true);
      expect(Object.keys(result.metafile.outputs).length).toBeGreaterThan(1);
      expect(Array.isArray(result.warnings)).toBe(true);

      const startChunk = Object.entries(result.metafile.outputs).find(([, o]) =>
        Object.keys(o.inputs).some((i) => i.endsWith("apps/daemon/src/oss/start.ts"))
      );
      expect(startChunk, "a chunk holds oss/start.ts").toBeDefined();
      expect(result.commandChunks).toContain(path.resolve(REPO_ROOT, startChunk![0]));

      const texts = await Promise.all(
        Object.keys(result.metafile.outputs).map((file) => fs.readFile(path.resolve(REPO_ROOT, file), "utf8"))
      );
      expect(texts.some((text) => text.includes("0.0.0-test"))).toBe(true);

      const violations = checkPackageGraph(result.metafile, {
        cliEntry: result.cliEntry,
        commandChunks: result.commandChunks,
        optional: OPTIONAL_PACKAGE_NAMES,
        hostInputPattern: HOST_INPUT_PATTERN,
        absWorkingDir: REPO_ROOT,
      });
      expect(Array.isArray(violations)).toBe(true);
      console.info(
        `package graph: ${violations.length} violation(s)\n${violations.map((v) => formatViolation(v)).join("\n")}`
      );
    },
    120_000
  );

  it(
    "removes stale draftmesh-cli*.mjs files from outdir first, and nothing else",
    async () => {
      const outdir = await tempDir();
      await fs.writeFile(path.join(outdir, "draftmesh-cli-OLDHASH.mjs"), "stale");
      await fs.writeFile(path.join(outdir, "keep.txt"), "keep");
      await fs.mkdir(path.join(outdir, "web"));
      // The build's own outcome does not matter here; the cleanup runs before it.
      await bundlePackage({ outdir, version: "0.0.0-test", commit: null, failOnWarnings: false }).catch(() => undefined);
      const names = await fs.readdir(outdir);
      expect(names).not.toContain("draftmesh-cli-OLDHASH.mjs");
      expect(names).toContain("keep.txt");
      expect(names).toContain("web");
    },
    120_000
  );
});

describe("optional packages", () => {
  it("lists names in a stable order with a feature each, and words the install hint", () => {
    expect(OPTIONAL_PACKAGE_NAMES).toEqual(OPTIONAL_PACKAGES.map((p) => p.name));
    expect(OPTIONAL_PACKAGE_NAMES.slice(0, 2)).toEqual(["pg", "@aws-sdk/client-s3"]);
    for (const p of OPTIONAL_PACKAGES) expect(p.feature.length).toBeGreaterThan(0);
    expect(installHint("pg")).toBe("npm i -g pg");
  });

  it("peerDependencyRanges(REPO_ROOT) returns an optional peer for every listed name", () => {
    const { peerDependencies, peerDependenciesMeta } = peerDependencyRanges(REPO_ROOT);
    expect(Object.keys(peerDependencies)).toEqual([...OPTIONAL_PACKAGE_NAMES]);
    for (const name of OPTIONAL_PACKAGE_NAMES) {
      expect(typeof peerDependencies[name]).toBe("string");
      expect(peerDependencies[name]).not.toMatch(/^workspace:/);
      expect(peerDependenciesMeta[name]).toEqual({ optional: true });
    }
  });

  describe("peerDependencyRanges over a fixture workspace", () => {
    async function fixture(manifests: Record<string, Record<string, unknown>>): Promise<string> {
      const root = await tempDir();
      await fs.writeFile(
        path.join(root, "pnpm-workspace.yaml"),
        'packages:\n  - "packages/*"\n  - "packages/stores/*"\n  - "apps/*"\n'
      );
      for (const [dir, manifest] of Object.entries(manifests)) {
        await fs.mkdir(path.join(root, dir), { recursive: true });
        await fs.writeFile(path.join(root, dir, "package.json"), JSON.stringify(manifest));
      }
      return root;
    }
    /** One declaration of every listed package, in the root. */
    const all = Object.fromEntries(OPTIONAL_PACKAGE_NAMES.map((name) => [name, "1.0.0"]));

    it("collects dependencies, optionalDependencies and peerDependencies, ignoring devDependencies", async () => {
      const { pg, ...rest } = all;
      const root = await fixture({
        ".": { dependencies: rest, devDependencies: { pg: "^0.0.1" } },
        "packages/stores/postgres": { peerDependencies: { pg: "^8.0.0" } },
        "apps/x": { optionalDependencies: { pg: "^8.0.0" } },
      });
      expect(pg).toBe("1.0.0");
      expect(peerDependencyRanges(root).peerDependencies.pg).toBe("^8.0.0");
    });

    it("throws when two workspaces disagree", async () => {
      const root = await fixture({ ".": { dependencies: all }, "packages/engine": { dependencies: { pdfkit: "0.19.0" } } });
      expect(() => peerDependencyRanges(root)).toThrow(/^pdfkit: workspaces declare different versions: /);
    });

    it("throws when no workspace declares a listed package", async () => {
      const { pdfkit: _gone, ...rest } = all;
      const root = await fixture({ ".": { dependencies: rest }, "apps/daemon": { devDependencies: { pdfkit: "1.0.0" } } });
      expect(() => peerDependencyRanges(root)).toThrow("pdfkit is listed as optional but no workspace depends on it");
    });

    it("rejects workspace: specs", async () => {
      const root = await fixture({ ".": { dependencies: { ...all, pg: "workspace:*" } } });
      expect(() => peerDependencyRanges(root)).toThrow(/pg.*workspace:/);
    });
  });
});
