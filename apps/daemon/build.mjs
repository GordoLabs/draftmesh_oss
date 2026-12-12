// ---------------------------------------------------------------------------
// Emits the publish-ready `draftmesh` npm package into dist/ (p7-interfaces §2):
// self-hosted DraftMesh in one package.
//
//   package.json            publishedManifest()
//   README.md               the root README, its relative links made absolute (publishedReadme)
//   LICENSE NOTICE          copies of the root files
//   bin/draftmesh.js        node-floor gate + sqlite-warning filter + compile cache, then the CLI
//   draftmesh-cli.mjs       the CLI entry (light: no host code in its static closure)
//   draftmesh-cli-<hash>.mjs code-split chunks (host, init, agent, adapters, renderers ...)
//   block-table-worker.mjs  the engine's parse worker, resolved beside its chunk
//   fonts/                  the DejaVu fonts the PDF renderer resolves beside its chunk
//   web/                    apps/web/dist, minus source maps and bundle-audit.json
//
// The workspace package stays `@draftmesh/daemon` and keeps shipping TS source
// (five dependencies are `workspace:*`), so publishing is a BUILD. The one
// esbuild invocation is bundlePackage (package-bundle.mjs); this script checks
// its graph (bundle-graph.mjs), adds the worker, the assets and the bin, and
// writes the manifest. It never runs vite: the web bundle must already exist
// (`pnpm build:package` builds it first).
//
// Inputs (environment):
//   DRAFTMESH_BUILD_OUT_DIR  where to emit (default apps/daemon/dist). A test
//                            builds into a scratch directory: `npm publish
//                            apps/daemon/dist` must never find a directory a
//                            test suite just deleted.
//   DRAFTMESH_BUILD_WEB_DIR  the built web app (default apps/web/dist).
//   DRAFTMESH_BUILD_COMMIT   the full commit to stamp; else HEAD of a clean tree.
// ---------------------------------------------------------------------------

import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeFloorGate, publishedManifest, publishedReadme, sqliteWarningFilter } from "./publish-manifest.mjs";
import {
  BLOCK_TABLE_WORKER,
  CLI_BUNDLE_NAME,
  NODE_BUNDLE_OPTIONS,
  PACKAGE_EXTERNALS,
  findInlinedExternals,
  findUnsafePackageLoad,
  lightCliViolations,
  outDirRefusal,
} from "./bundle-options.mjs";
import { OPTIONAL_PACKAGE_NAMES, peerDependencyRanges } from "./optional-packages.mjs";
import { HOST_INPUT_PATTERN, checkPackageGraph, formatViolation, outputContaining } from "./bundle-graph.mjs";
import { bundlePackage } from "./package-bundle.mjs";

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageRoot, "..", "..");

/** What the manifest's `files` names (p7-interfaces §2). */
const PACKAGE_FILES = ["bin/", "draftmesh-cli*.mjs", "block-table-worker.mjs", "fonts/", "web/", "README.md", "LICENSE", "NOTICE"];
const FONTS_DIR = path.join(repoRoot, "packages", "engine", "src", "export", "fonts");

/** @param {string} message */
function fail(message) {
  process.stderr.write(`draftmesh build: ${message}\n`);
  process.exit(1);
}

// --- 1. Where, which version, which commit ----------------------------------

const outOverride = process.env.DRAFTMESH_BUILD_OUT_DIR;
const outDir = outOverride !== undefined && outOverride !== "" ? path.resolve(outOverride) : path.join(packageRoot, "dist");
const version = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")).version;

function verifiedBuildCommit() {
  const supplied = process.env.DRAFTMESH_BUILD_COMMIT;
  if (supplied !== undefined) {
    if (!/^[0-9a-f]{40}$/i.test(supplied)) fail("DRAFTMESH_BUILD_COMMIT must be a full Git commit SHA");
    return supplied.toLowerCase();
  }
  try {
    // A dirty source tree does not correspond to its HEAD. Do not stamp it as
    // though that commit described the code in this artifact.
    if (execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).trim() !== "") return "";
    const head = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    return /^[0-9a-f]{40}$/i.test(head) ? head.toLowerCase() : "";
  } catch {
    return "";
  }
}
const commit = verifiedBuildCommit();

// --- 2. The web bundle must already be built --------------------------------

const webOverride = process.env.DRAFTMESH_BUILD_WEB_DIR;
const webDir = webOverride !== undefined && webOverride !== "" ? path.resolve(webOverride) : path.join(repoRoot, "apps", "web", "dist");
if (!existsSync(path.join(webDir, "index.html"))) {
  fail(`Web bundle missing at ${webDir}: run pnpm --filter @draftmesh/web build (or pnpm build:package)`);
}

// --- 3. The output directory: refuse anything whose emptying deletes more than a build

{
  const refusal = outDirRefusal({
    outDir,
    overridden: outOverride !== undefined && outOverride !== "",
    repoRoot,
    packageRoot,
    homeDir: os.homedir(),
    tmpDir: os.tmpdir(),
    exists: existsSync,
    list: (dir) => readdirSync(dir),
  });
  if (refusal !== null) fail(`refusing to empty ${outDir}: ${refusal}`);
  // Belt and braces, independent of the rule above.
  if (path.parse(path.resolve(outDir)).root === path.resolve(outDir)) fail(`refusing to empty ${outDir}`);
}
await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(path.join(outDir, "bin"), { recursive: true });
const realOutDir = await fs.realpath(outDir);

// --- 4. The bundle: fails on any esbuild warning and on an inlined external --

const bundle = await bundlePackage({ outdir: realOutDir, version, commit: commit === "" ? null : commit });

// --- 5. The graph rules (p7-interfaces §5.3) ---------------------------------
{
  // The metafile is relative to the bundle's working directory (the repo root).
  const entryOutput = outputContaining(bundle.metafile, "apps/daemon/src/cli-main.ts");
  if (entryOutput === null || path.resolve(repoRoot, entryOutput) !== bundle.cliEntry) {
    fail(`the graph check cannot find the CLI entry ${bundle.cliEntry} in the metafile (found ${entryOutput})`);
  }
  const violations = checkPackageGraph(bundle.metafile, {
    cliEntry: bundle.cliEntry,
    commandChunks: bundle.commandChunks,
    optional: OPTIONAL_PACKAGE_NAMES,
    hostInputPattern: HOST_INPUT_PATTERN,
    absWorkingDir: repoRoot,
  });
  if (violations.length > 0) {
    fail(`the package graph breaks ${violations.length} rule(s):\n${violations.map(formatViolation).join("\n")}`);
  }
}

// --- 6. No package-relative load in any emitted chunk (#613, #1137) ---------

const cliOutputs = Object.keys(bundle.metafile.outputs)
  .map((file) => path.resolve(repoRoot, file))
  .filter((file) => file.endsWith(".mjs"));
for (const file of cliOutputs) {
  const unsafe = findUnsafePackageLoad(await fs.readFile(file, "utf8"));
  if (unsafe !== null) {
    fail(
      `${path.basename(file)} loads package-relative data that an ESM bundle cannot reach ` +
        `(a free __dirname, #613, or a runtime require of a "#" package import, #1137). ` +
        `Offending line: ${unsafe.trim().slice(0, 200)}`
    );
  }
}

// --- 7. The block-table worker, beside the chunk that starts it (#1642) -----
{
  const outfile = path.join(realOutDir, BLOCK_TABLE_WORKER.name);
  const result = await esbuild.build({
    ...NODE_BUNDLE_OPTIONS,
    entryPoints: [path.join(repoRoot, BLOCK_TABLE_WORKER.entry)],
    outfile,
    external: PACKAGE_EXTERNALS,
    metafile: true,
  });
  if (result.warnings.length > 0) {
    fail(`esbuild warned on ${BLOCK_TABLE_WORKER.name}:\n${esbuild.formatMessagesSync(result.warnings, { kind: "warning" }).join("\n")}`);
  }
  const inlined = findInlinedExternals(result.metafile, PACKAGE_EXTERNALS);
  if (inlined.length > 0) fail(`${BLOCK_TABLE_WORKER.name} bundled a package it must leave external: ${inlined.slice(0, 3).join(", ")}`);
  const unsafe = findUnsafePackageLoad(await fs.readFile(outfile, "utf8"));
  if (unsafe !== null) fail(`${BLOCK_TABLE_WORKER.name} loads package-relative data an ESM bundle cannot reach: ${unsafe.trim().slice(0, 200)}`);
}

// --- 8. Assets ---------------------------------------------------------------

// The PDF renderer resolves ./fonts/ beside the chunk it was bundled into.
await fs.mkdir(path.join(realOutDir, "fonts"));
for (const name of (await fs.readdir(FONTS_DIR)).sort()) {
  if (name.endsWith(".ttf") || name === "LICENSE" || name === "README.md") {
    await fs.copyFile(path.join(FONTS_DIR, name), path.join(realOutDir, "fonts", name));
  }
}
// The SPA, served from ./web/ beside the host chunk (resolveWebDist). No source maps.
await fs.cp(webDir, path.join(realOutDir, "web"), {
  recursive: true,
  filter: (source) => {
    const name = path.basename(source);
    return !name.endsWith(".map") && name !== "bundle-audit.json";
  },
});
for (const name of ["LICENSE", "NOTICE"]) {
  await fs.copyFile(path.join(repoRoot, name), path.join(realOutDir, name));
}
// The package page has no repository around it: the README's relative links
// (docs/, docker-compose.yml, examples/) are made absolute to the repository,
// at the commit built from when there is one.
await fs.writeFile(
  path.join(realOutDir, "README.md"),
  publishedReadme(await fs.readFile(path.join(repoRoot, "README.md"), "utf8"), { ref: commit !== "" ? commit : "main" })
);

// --- 9. The bin --------------------------------------------------------------

const binPath = path.join(realOutDir, "bin", "draftmesh.js");
const binText = `#!/usr/bin/env node
// The published \`draftmesh\` entry point: plain Node, no loader, no dev
// tooling. The CLI bundle runs the command on import (its argv is process.argv).
import * as module from "node:module";

${nodeFloorGate()}

${sqliteWarningFilter()}

// Keep V8's compiled code for the bundles in Node's own compile-cache directory
// (os.tmpdir() by default; NODE_DISABLE_COMPILE_CACHE=1 turns it off), so a
// repeat CLI call skips recompiling the chunks it loads (#998). A cache failure
// never fails the call.
module.enableCompileCache?.();

await import("../${CLI_BUNDLE_NAME}");
`;
await fs.writeFile(binPath, binText);
await fs.chmod(binPath, 0o755);

// --- 10. The bin loads the CLI entry ----------------------------------------
{
  const cliFiles = await Promise.all(
    cliOutputs.map(async (file) => ({ name: path.basename(file), text: await fs.readFile(file, "utf8") }))
  );
  const problems = lightCliViolations(cliFiles, binText);
  if (problems.length > 0) fail(`the CLI entry breaks its contract (#998):\n  ${problems.join("\n  ")}`);
}

// --- 11. The manifest --------------------------------------------------------

await fs.writeFile(
  path.join(realOutDir, "package.json"),
  `${JSON.stringify(
    publishedManifest({
      version,
      files: PACKAGE_FILES,
      // #672: the release publishes the packed tarball, so the commit npm
      // records must already be in it. Absent when the tree was dirty.
      ...(commit !== "" ? { gitHead: commit } : {}),
      peer: peerDependencyRanges(repoRoot),
    }),
    null,
    2
  )}\n`
);

// --- 12. Summary -------------------------------------------------------------
{
  /** @type {Array<{ rel: string, size: number }>} */
  const files = [];
  /** @param {string} dir */
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push({ rel: path.relative(realOutDir, full), size: (await fs.stat(full)).size });
    }
  };
  await walk(realOutDir);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 5);
  process.stdout.write(
    `draftmesh ${version}: ${files.length} files, ${(total / 1024).toFixed(1)} KiB unpacked → ${outDir}\n` +
      largest.map((f) => `  ${(f.size / 1024).toFixed(1).padStart(9)} KiB  ${f.rel}\n`).join("")
  );
}
