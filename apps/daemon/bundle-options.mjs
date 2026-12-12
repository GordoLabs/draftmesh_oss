// ---------------------------------------------------------------------------
// The esbuild settings a published Node bundle uses (the `draftmesh` CLI,
// build.mjs), the packages a bundle must leave external, and the guards the
// build runs — factored out so a test can bundle with EXACTLY the build's own
// options without running a whole build.
//
// pdfkit loads data that lives inside its own package directory, located
// relative to its own file. Flattened into a bundle, "its own file" becomes the
// bundle, and the data is not there:
// - #613 (pdfkit <= 0.19): `fs.readFileSync(__dirname + "/data/Helvetica.afm")`
//   in its CJS build. An ESM bundle has no `__dirname`, so every PDF export
//   died with `ReferenceError: __dirname is not defined` and the route
//   answered 500.
// - #1137 (pdfkit 0.20): esbuild now picks its Node ESM build
//   (`exports["."].node.import`), which has no `__dirname` at all. It loads
//   the standard-font metrics as `createRequire(import.meta.url)(
//   "#standard-fonts/Helvetica")` — a package `imports` specifier, resolved
//   against the package.json nearest `import.meta.url`. Bundled, that is the
//   bundle's own manifest, which maps no `#standard-fonts/*`, so
//   `new PDFDocument()` throws `Cannot find module '#standard-fonts/Helvetica'`
//   — the same 500, by another route, and invisible to a `__dirname` scan.
// pdfkit is therefore external (an optional peer, optional-packages.mjs), and
// the build refuses a bundle that breaks either way: `findInlinedExternals`
// reads esbuild's metafile, so an external that got flattened in is refused
// whatever its code looks like, and `findUnsafePackageLoad` refuses any bundled
// module (the next such dependency) that still loads its data in one of the
// two shapes above.
// ---------------------------------------------------------------------------

import * as path from "node:path";
import { OPTIONAL_PACKAGE_NAMES } from "./optional-packages.mjs";

export const PDFKIT = "pdfkit";

/**
 * The packages a bundle never flattens: exactly the optional peers
 * (p7-interfaces §3). A mutable copy, so it can be handed to esbuild.
 */
export const PACKAGE_EXTERNALS = [...OPTIONAL_PACKAGE_NAMES];

/**
 * @deprecated Use PACKAGE_EXTERNALS. Kept only because bundled-export.test.ts
 * still imports it.
 */
export const DAEMON_EXTERNALS = PACKAGE_EXTERNALS;

/**
 * The shared esbuild options: ESM for Node 24, with a `require` shim for
 * transitively-bundled CJS. Callers add entry/outfile/external/define.
 */
export const NODE_BUNDLE_OPTIONS = {
  bundle: true,
  platform: "node",
  format: "esm",
  // Matches the published floor (NODE_FLOOR in publish-manifest.mjs): this
  // package is launched by whatever Node a user's harness or shell found, not
  // by the repo's own toolchain.
  target: "node24",
  // A transitively-bundled CJS dependency reaches for `require`, which does
  // not exist in an ESM output file; without this shim the bundle dies at
  // first call rather than at build time.
  banner: {
    js: "import { createRequire as __nodeCreateRequire } from 'node:module';\nconst require = __nodeCreateRequire(import.meta.url);",
  },
  logLevel: "silent",
};

/**
 * #1642: the anchored-block parse worker. The host starts it as
 * `new URL("./block-table-worker.mjs", import.meta.url)`, which in source is
 * beside block-table-pool.ts and in a bundled host must be beside the host
 * bundle, under exactly this name. Paths are relative to the repo root.
 */
export const BLOCK_TABLE_WORKER = {
  entry: "packages/engine/src/docs/block-table-worker.mjs",
  name: "block-table-worker.mjs",
};

const FREE_DIRNAME = /\b__dirname\b/u;
// A runtime require of a package `imports` specifier (`#name/...`): the shim in
// the banner and pdfkit 0.20's own `createRequire(import.meta.url)` both bind
// to the bundle's URL, so the `#` resolves against the WRONG package.json. The
// identifier may carry a bundler or rollup suffix (`require$1`, `require2`).
const RUNTIME_PACKAGE_IMPORT = /\brequire[\w$]*\s*\(\s*["'`]#/u;

/**
 * The first line of an ESM bundle that loads package-relative data in a way
 * the bundle cannot satisfy, or null:
 * - a free `__dirname`, which an ESM output file never defines, so the CJS
 *   module that mentions it throws a ReferenceError when that path runs (#613).
 *   Deliberately not `__filename`: undici's typeof-guarded use of it is
 *   harmless and would be a false positive.
 * - a runtime `require("#…")` of a package `imports` specifier, which resolves
 *   against the bundle's package.json instead of its owner's (#1137).
 *
 * @param {string} text
 * @returns {string | null}
 */
export function findUnsafePackageLoad(text) {
  for (const line of text.split("\n")) {
    if (FREE_DIRNAME.test(line) || RUNTIME_PACKAGE_IMPORT.test(line)) return line;
  }
  return null;
}

/**
 * The bundle inputs (esbuild metafile keys) that belong to a package the
 * bundle was meant to leave external, or an empty array. Version-independent:
 * it does not care how the flattened package fails, only that it was
 * flattened (#613, #1137).
 *
 * @param {{ inputs: Record<string, unknown> }} metafile
 * @param {string[]} externals
 * @returns {string[]}
 */
export function findInlinedExternals(metafile, externals) {
  const owners = externals
    .filter((name) => !name.startsWith("#"))
    .map((name) => `node_modules/${name}/`);
  return Object.keys(metafile.inputs).filter((input) => {
    const normalized = input.replaceAll("\\", "/");
    return owners.some((owner) => normalized.startsWith(owner) || normalized.includes(`/${owner}`));
  });
}

// ---------------------------------------------------------------------------
// #998: the CLI entry. `bin/draftmesh.js` imports draftmesh-cli.mjs, which
// (with its lazily-loaded draftmesh-cli-<hash>.mjs chunks) runs every verb.
// What the entry may statically reach is checked over the metafile by
// checkPackageGraph's cli-not-light rule (bundle-graph.mjs); pdfkit legitimately
// appears in a lazy chunk's dynamic import. This check covers the emitted
// files: the entry exists, and the bin loads it.
// ---------------------------------------------------------------------------

export const CLI_BUNDLE_NAME = "draftmesh-cli.mjs";
/** The CLI entry and its hashed chunks. */
export const CLI_FILE_PATTERN = /^draftmesh-cli(?:-[A-Z0-9]+)?\.mjs$/u;

const BIN_IMPORTS_CLI = /^await import\("\.\.\/draftmesh-cli\.mjs"\);$/mu;

/**
 * Every way the emitted light CLI breaks its contract, as one line each, or an
 * empty array. `cliFiles` are the CLI entry and its chunks; `binText` is
 * bin/draftmesh.js.
 *
 * @param {{ name: string, text: string }[]} cliFiles
 * @param {string} binText
 * @returns {string[]}
 */
export function lightCliViolations(cliFiles, binText) {
  const problems = [];
  if (!cliFiles.some((file) => file.name === CLI_BUNDLE_NAME)) problems.push(`${CLI_BUNDLE_NAME} is missing`);
  if (!BIN_IMPORTS_CLI.test(binText)) problems.push(`bin/draftmesh.js does not import ../${CLI_BUNDLE_NAME}`);
  return problems;
}

// ---------------------------------------------------------------------------
// The build empties its output directory first. This decides whether that is
// safe: never a filesystem root, the repository (or a directory holding it),
// the home or temp directory itself, apps/daemon or one of its source
// directories, and, for an override, never a directory holding files a build
// does not write.
// ---------------------------------------------------------------------------

/** The top-level names a previous build leaves behind (p7-interfaces §2). */
export const BUILD_ENTRIES = Object.freeze(["package.json", "bin", "block-table-worker.mjs", "fonts", "web", "README.md", "LICENSE", "NOTICE"]);

/**
 * @param {string} parent
 * @param {string} child
 * @param {import("node:path").PlatformPath} p
 */
function strictlyInside(parent, child, p) {
  const rel = p.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !p.isAbsolute(rel);
}

/**
 * Why `outDir` may not be emptied, or null when it may.
 *
 * @param {{
 *   outDir: string,
 *   overridden: boolean,
 *   repoRoot: string,
 *   packageRoot: string,
 *   homeDir: string,
 *   tmpDir: string,
 *   exists: (p: string) => boolean,
 *   list: (p: string) => string[],
 *   pathApi?: import("node:path").PlatformPath,
 * }} opts
 * @returns {string | null}
 */
export function outDirRefusal({ outDir, overridden, repoRoot, packageRoot, homeDir, tmpDir, exists, list, pathApi }) {
  const p = pathApi ?? path;
  const dir = p.resolve(outDir);
  if (p.parse(dir).root === dir) return "it is a filesystem root";
  if (dir === p.resolve(repoRoot) || strictlyInside(dir, repoRoot, p)) return "it is the repository root or contains it";
  if (dir === p.resolve(homeDir) || dir === p.resolve(tmpDir)) return "it is the home or temp directory itself";
  if (dir === p.resolve(packageRoot) || strictlyInside(dir, packageRoot, p)) return "it is apps/daemon or contains it";
  const defaultOut = p.join(packageRoot, "dist");
  if (dir === defaultOut || strictlyInside(defaultOut, dir, p)) return null;
  if (!overridden) return "it is not apps/daemon/dist";
  if (strictlyInside(repoRoot, dir, p)) {
    if (!strictlyInside(packageRoot, dir, p)) return "it is inside the repository but outside apps/daemon/";
    // A new scratch directory under apps/daemon is fine; an existing source directory is not.
    const first = p.relative(packageRoot, dir).split(p.sep)[0];
    if (exists(p.join(packageRoot, first))) return `it is inside apps/daemon/${first}, which is not a build directory`;
  }
  if (exists(dir)) {
    const stray = list(dir).filter((name) => !BUILD_ENTRIES.includes(name) && !CLI_FILE_PATTERN.test(name));
    if (stray.length > 0) return `it holds files a build never writes (${stray.slice(0, 3).join(", ")})`;
  }
  return null;
}
