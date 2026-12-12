// The published `draftmesh` manifest, the bin's snippets and the bundle
// settings it shares (p7-interfaces §1, §2). The full build is asserted in
// publish-package.integration.test.ts; this pins the pure functions.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  NODE_FLOOR,
  NODE_FLOOR_GAPS,
  REPOSITORY_URL,
  nodeFloorGate,
  publishedManifest,
  sqliteWarningFilter,
} from "../publish-manifest.mjs";
import {
  CLI_BUNDLE_NAME,
  DAEMON_EXTERNALS,
  NODE_BUNDLE_OPTIONS,
  PACKAGE_EXTERNALS,
  lightCliViolations,
  outDirRefusal,
} from "../bundle-options.mjs";
import { OPTIONAL_PACKAGE_NAMES, peerDependencyRanges } from "../optional-packages.mjs";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(packageRoot, "..", "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const FILES = ["bin/", "draftmesh-cli*.mjs", "block-table-worker.mjs", "fonts/", "web/", "README.md", "LICENSE", "NOTICE"];
const PEER = {
  peerDependencies: { pg: "^8.16.0", pdfkit: "0.20.2" },
  peerDependenciesMeta: { pg: { optional: true as const }, pdfkit: { optional: true as const } },
};
const KEYS = [
  "name",
  "version",
  "description",
  "license",
  "repository",
  "type",
  "bin",
  "files",
  "engines",
  "dependencies",
  "peerDependencies",
  "peerDependenciesMeta",
];

describe("publishedManifest (p7-interfaces §2)", () => {
  it("has exactly the §2 keys, in order, and gitHead only when given", () => {
    expect(Object.keys(publishedManifest({ version: "1.0.0", files: FILES, peer: PEER }))).toEqual(KEYS);
    expect(Object.keys(publishedManifest({ version: "1.0.0", files: FILES, gitHead: SHA, peer: PEER }))).toEqual([
      ...KEYS,
      "gitHead",
    ]);
    expect(publishedManifest({ version: "1.0.0", files: FILES, gitHead: SHA, peer: PEER }).gitHead).toBe(SHA);
    expect(() => publishedManifest({ version: "1.0.0", files: FILES, gitHead: "0123456", peer: PEER })).toThrow(
      /full lowercase commit/u
    );
  });

  it("declares Apache-2.0, the draftmesh repo, one bin, no dependencies and only optional peers", () => {
    const manifest = publishedManifest({ version: "1.2.3", files: FILES, peer: PEER });
    expect(manifest).toMatchObject({
      name: "draftmesh",
      version: "1.2.3",
      license: "Apache-2.0",
      type: "module",
      files: FILES,
      engines: { node: ">=24.11.0" },
      dependencies: {},
    });
    expect(manifest.repository).toEqual({ type: "git", url: REPOSITORY_URL, directory: "apps/daemon" });
    expect(REPOSITORY_URL).toBe("git+https://github.com/draftmesh/draftmesh.git");
    expect(manifest.bin).toEqual({ draftmesh: "bin/draftmesh.js" });
    expect(manifest.peerDependencies).toEqual(PEER.peerDependencies);
    for (const name of Object.keys(manifest.peerDependencies)) {
      expect(manifest.peerDependenciesMeta[name], name).toEqual({ optional: true });
    }
    expect(Object.keys(manifest.peerDependenciesMeta).sort()).toEqual(Object.keys(manifest.peerDependencies).sort());
    for (const gone of ["scripts", "optionalDependencies", "devDependencies", "bundleDependencies", "bundledDependencies", "imports"]) {
      expect(manifest, gone).not.toHaveProperty(gone);
    }
  });

  it("refuses a peer that is not optional", () => {
    expect(() =>
      publishedManifest({
        version: "1.0.0",
        files: FILES,
        peer: { peerDependencies: { pg: "^8" }, peerDependenciesMeta: {} } as never,
      })
    ).toThrow(/must be optional/u);
  });

  it("carries every optional package, as the workspaces declare it, when given peerDependencyRanges()", () => {
    const manifest = publishedManifest({ version: "1.0.0", files: FILES, peer: peerDependencyRanges(repoRoot) });
    expect(Object.keys(manifest.peerDependencies).sort()).toEqual([...OPTIONAL_PACKAGE_NAMES].sort());
    for (const name of OPTIONAL_PACKAGE_NAMES) expect(manifest.peerDependenciesMeta[name]).toEqual({ optional: true });
  });

  it("names no hosted DraftMesh hostname", () => {
    const json = JSON.stringify(publishedManifest({ version: "1.0.0", files: FILES, gitHead: SHA, peer: peerDependencyRanges(repoRoot) }));
    expect(json).not.toMatch(new RegExp(`[a-z0-9-]+\\.draftmesh\\.(?:com|dev|app)`, "iu"));
    expect(json).not.toContain("Gordo" + "Labs");
  });
});

describe("the published Node floor (p7-interfaces §1)", () => {
  const parts = (v: string): number[] => v.split(".").map(Number);
  const atLeast = (a: string, b: string): boolean => {
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
    return true;
  };

  it("is 24.11.0 with no gaps, what engines declares, and no higher than the repo's dev floor", async () => {
    expect(NODE_FLOOR).toBe("24.11.0");
    expect(NODE_FLOOR_GAPS).toEqual([]);
    expect(publishedManifest({ version: "1.0.0", files: [], peer: PEER }).engines).toEqual({ node: `>=${NODE_FLOOR}` });
    const root = JSON.parse(await fs.readFile(join(repoRoot, "package.json"), "utf8")) as { engines: { node: string } };
    const devFloor = /^>=\s*(\d+\.\d+\.\d+)$/u.exec(root.engines.node)?.[1];
    expect(devFloor).toBeDefined();
    expect(atLeast(devFloor!, NODE_FLOOR)).toBe(true);
  });

  /** Runs the gate under a stubbed Node version; returns the exit code (null: it ran on) and stderr. */
  function gateOn(node: string): { exit: number | null; stderr: string } {
    let stderr = "";
    const sandbox = {
      process: {
        versions: { node },
        version: `v${node}`,
        stderr: { write: (text: string) => (stderr += text) },
        exit: (code: number) => {
          throw Object.assign(new Error("exit"), { exitCode: code });
        },
      },
    };
    try {
      vm.runInNewContext(nodeFloorGate(), sandbox);
      return { exit: null, stderr };
    } catch (err) {
      return { exit: (err as { exitCode: number }).exitCode, stderr };
    }
  }

  it("refuses 24.10.0 by name with exit 1 and runs on 24.11.0 and 26.0.0", () => {
    const refused = gateOn("24.10.0");
    expect(refused.exit).toBe(1);
    expect(refused.stderr).toContain("DraftMesh needs Node.js 24.11 or newer; this is v24.10.0.");
    expect(gateOn("22.19.0").exit).toBe(1);
    expect(gateOn("24.11.0")).toEqual({ exit: null, stderr: "" });
    expect(gateOn("26.0.0")).toEqual({ exit: null, stderr: "" });
  });
});

describe("the bin's sqlite ExperimentalWarning filter", () => {
  function run(body: string): { status: number | null; stderr: string } {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `${sqliteWarningFilter()}\n${body}`], {
      encoding: "utf8",
    });
    return { status: result.status, stderr: result.stderr };
  }

  it("drops only the SQLite ExperimentalWarning, in every emitWarning shape", () => {
    const quiet = run(
      [
        'process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");',
        'process.emitWarning("SQLite is an experimental feature", { type: "ExperimentalWarning" });',
        'const e = new Error("SQLite is experimental"); e.name = "ExperimentalWarning"; process.emitWarning(e);',
        "await new Promise((r) => setTimeout(r, 20));",
      ].join("\n")
    );
    expect(quiet.status).toBe(0);
    expect(quiet.stderr).toBe("");

    const loud = run(
      [
        'process.emitWarning("Fetch is experimental", "ExperimentalWarning");',
        'process.emitWarning("sqlite is slow", "DeprecationWarning");',
        "await new Promise((r) => setTimeout(r, 20));",
      ].join("\n")
    );
    expect(loud.status).toBe(0);
    expect(loud.stderr).toContain("Fetch is experimental");
    expect(loud.stderr).toContain("sqlite is slow");
  });

  it("installs once, under the flag quiet-sqlite-warning.ts checks", () => {
    const out = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `${sqliteWarningFilter()}\nconst first = process.emitWarning;\n${sqliteWarningFilter()}\nprocess.stdout.write(String(process.emitWarning === first) + String(process[Symbol.for("draftmesh.quietSqliteWarning")]));`,
      ],
      { encoding: "utf8" }
    );
    expect(out.stdout).toBe("truetrue");
  });
});

describe("bundle-options.mjs (p7-interfaces §1, §3)", () => {
  it("targets node24 and leaves exactly the optional packages external", () => {
    expect(NODE_BUNDLE_OPTIONS.target).toBe("node24");
    expect(PACKAGE_EXTERNALS).toEqual([...OPTIONAL_PACKAGE_NAMES]);
    expect(DAEMON_EXTERNALS).toEqual(PACKAGE_EXTERNALS);
  });

  it("lightCliViolations checks only the entry and the bin's import of it; pdfkit in a chunk is fine", () => {
    const bin = 'await import("../draftmesh-cli.mjs");\n';
    const entry = [{ name: CLI_BUNDLE_NAME, text: 'const m = await import("./draftmesh-cli-AB12.mjs");\n' }];
    expect(lightCliViolations([...entry, { name: "draftmesh-cli-AB12.mjs", text: 'import PDFDocument from "pdfkit";\n' }], bin)).toEqual([]);
    expect(lightCliViolations([], bin)).toEqual(["draftmesh-cli.mjs is missing"]);
    expect(lightCliViolations(entry, 'import("../draftmesh-cli.mjs");\n')).toEqual([
      "bin/draftmesh.js does not import ../draftmesh-cli.mjs",
    ]);
  });
});

describe("build.mjs wires the checks it is meant to run", () => {
  // A real graph violation cannot be induced in a Docker-free build without a
  // hook, so this pins the wiring: without absWorkingDir the metafile keys
  // resolve against the wrong directory and the rules pass vacuously.
  it("runs checkPackageGraph against the repo root, guarded by locating the CLI entry", async () => {
    const build = await fs.readFile(join(packageRoot, "build.mjs"), "utf8");
    expect(build).toContain("bundlePackage(");
    expect(build).toMatch(/checkPackageGraph\(bundle\.metafile, \{[^}]*absWorkingDir: repoRoot,[^}]*\}\)/su);
    expect(build).toContain('outputContaining(bundle.metafile, "apps/daemon/src/cli-main.ts")');
    expect(build).toContain("violations.map(formatViolation)");
    expect(build).toContain("findUnsafePackageLoad(");
    expect(build).toContain("lightCliViolations(cliFiles, binText)");
    expect(build).toContain("outDirRefusal(");
    expect(build).toMatch(/JSON\.stringify\(\s*publishedManifest\(/u);
    expect(build).toContain("peer: peerDependencyRanges(repoRoot)");
    // The build never runs vite.
    expect(build).not.toMatch(/vite build|from "vite"/u);
  });
});

describe("outDirRefusal: what the build will empty", () => {
  const repo = "/work/repo";
  const pkg = "/work/repo/apps/daemon";
  const existing = new Set([`${pkg}/src`, `${pkg}/test`, `${pkg}/dist`, "/scratch/old", "/scratch/mixed"]);
  const listing: Record<string, string[]> = {
    "/scratch/old": ["package.json", "bin", "draftmesh-cli.mjs", "draftmesh-cli-AB12.mjs", "web", "fonts"],
    "/scratch/mixed": ["package.json", "notes.txt"],
  };
  const refusal = (outDir: string, overridden = true) =>
    outDirRefusal({
      outDir,
      overridden,
      repoRoot: repo,
      packageRoot: pkg,
      homeDir: "/home/u",
      tmpDir: "/tmp",
      exists: (p) => existing.has(p),
      list: (p) => listing[p] ?? [],
      pathApi: path.posix,
    });

  it("refuses a root, the repo, an ancestor of it, home, temp, apps/daemon and its source dirs", () => {
    for (const dir of ["/", repo, "/work", "/home/u", "/tmp", pkg, `${pkg}/src`, `${pkg}/test/x`, `${repo}/apps/web`, `${repo}/packages`]) {
      expect(refusal(dir), dir).not.toBeNull();
    }
  });

  it("accepts the default dist, a fresh scratch directory and a previous build; refuses stray files", () => {
    expect(refusal(`${pkg}/dist`, false)).toBeNull();
    expect(refusal(`${pkg}/dist`)).toBeNull();
    expect(refusal(`${pkg}/.scratch-build`)).toBeNull();
    expect(refusal("/scratch/new")).toBeNull();
    expect(refusal("/scratch/old")).toBeNull();
    expect(refusal("/scratch/mixed")).toMatch(/notes\.txt/u);
    expect(refusal("/scratch/new", false)).not.toBeNull();
  });
});
