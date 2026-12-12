// ---------------------------------------------------------------------------
// The one esbuild invocation for the published `draftmesh` package (Phase 7,
// p7-interfaces §5.2): src/cli-main.ts as entry `draftmesh-cli`, code-split
// into draftmesh-cli-<hash>.mjs chunks, every optional package external.
//
// It writes the bundle and nothing else: assets, bin/ and package.json are
// build.mjs's job, and it never touches apps/daemon/dist unless asked to.
// ---------------------------------------------------------------------------

import * as esbuild from "esbuild";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_BUNDLE_OPTIONS, findInlinedExternals } from "./bundle-options.mjs";
import { OPTIONAL_PACKAGE_NAMES } from "./optional-packages.mjs";

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageRoot, "..", "..");

const ENTRY_NAME = "draftmesh-cli";
const ENTRY = "apps/daemon/src/cli-main.ts";
const OUTPUT_PATTERN = /^draftmesh-cli.*\.mjs$/u;
const START_INPUT = "apps/daemon/src/oss/start.ts";
const COMMAND_INPUTS = [START_INPUT, "apps/daemon/src/oss/agent-cli.ts", "apps/daemon/src/oss/init.ts"];

/**
 * @param {import("esbuild").Metafile} metafile
 * @param {string} inputSuffix
 * @returns {string | null} the metafile output key whose inputs include it
 */
function outputWithInput(metafile, inputSuffix) {
  for (const [file, output] of Object.entries(metafile.outputs)) {
    if (Object.keys(output.inputs).some((input) => input.replaceAll("\\", "/").endsWith(inputSuffix))) return file;
  }
  return null;
}

/**
 * @param {{ outdir: string, version: string, commit: string | null, failOnWarnings?: boolean }} opts
 * @returns {Promise<import("./package-bundle.d.mts").PackageBundleResult>}
 */
export async function bundlePackage({ outdir, version, commit, failOnWarnings = true }) {
  await fs.mkdir(outdir, { recursive: true });
  // esbuild reports real paths (/private/var/… on macOS, not /var/…).
  const realOutdir = await fs.realpath(outdir);
  for (const name of await fs.readdir(realOutdir)) {
    if (OUTPUT_PATTERN.test(name)) await fs.rm(path.join(realOutdir, name), { force: true });
  }

  const result = await esbuild.build({
    ...NODE_BUNDLE_OPTIONS,
    absWorkingDir: repoRoot,
    entryPoints: { [ENTRY_NAME]: ENTRY },
    outdir: realOutdir,
    splitting: true,
    chunkNames: `${ENTRY_NAME}-[hash]`,
    outExtension: { ".js": ".mjs" },
    metafile: true,
    external: [...OPTIONAL_PACKAGE_NAMES],
    define: {
      __DRAFTMESH_VERSION__: JSON.stringify(version),
      __DRAFTMESH_BUILD_COMMIT__: JSON.stringify(commit),
      __DRAFTMESH_PACKAGED__: "true",
    },
  });

  const warnings = result.warnings.length > 0
    ? await esbuild.formatMessages(result.warnings, { kind: "warning" })
    : [];
  if (failOnWarnings && warnings.length > 0) {
    throw new Error(
      `esbuild reported ${warnings.length} warning(s); refusing to emit a package:\n${warnings.join("\n")}`
    );
  }

  // A package that must stay external was flattened in (#613, #1137).
  const inlined = findInlinedExternals(result.metafile, [...OPTIONAL_PACKAGE_NAMES]);
  if (inlined.length > 0) {
    throw new Error(
      `the package bundle inlined a package it must leave external: ${inlined.slice(0, 5).join(", ")}` +
        (inlined.length > 5 ? ` (and ${inlined.length - 5} more)` : "")
    );
  }

  const cliEntry = path.join(realOutdir, `${ENTRY_NAME}.mjs`);
  const outputs = Object.keys(result.metafile.outputs).map((file) => path.resolve(repoRoot, file));
  if (!outputs.includes(cliEntry)) {
    throw new Error(`esbuild did not emit ${ENTRY_NAME}.mjs; emitted ${outputs.map((f) => path.basename(f)).join(", ")}`);
  }

  /** @type {string[]} */
  const commandChunks = [];
  for (const input of COMMAND_INPUTS) {
    const file = outputWithInput(result.metafile, input);
    if (file === null) {
      if (input === START_INPUT) {
        throw new Error(
          `the package bundle does not contain ${START_INPUT}: \`draftmesh start\` would not ship. ` +
            `Its dispatch import must be a string-literal import() so esbuild follows it.`
        );
      }
      continue;
    }
    const abs = path.resolve(repoRoot, file);
    if (!commandChunks.includes(abs)) commandChunks.push(abs);
  }

  return { metafile: result.metafile, cliEntry, commandChunks, warnings };
}
