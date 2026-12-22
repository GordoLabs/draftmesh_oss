#!/usr/bin/env node

// The release constants and the dev version rule for the one published
// package, `draftmesh` (the self-hosted server, CLI and web app), versioned by
// apps/daemon/package.json in the repository REPO_SLUG. Other workspace
// manifests carry internal version numbers that never gate a release.
//
// Nothing here publishes, reads npm or holds a credential. The one release path
// is scripts/release-npm.sh, which the owner runs by hand and which reads
// REPO_SLUG from here. CI's package job uses `devVersion` and `set-version` to
// build and smoke-test a dev-channel package that is never published.
//
//   node scripts/npm-release-plan.mjs set-version <v>   # write <v> into the draftmesh workspace manifest (dev builds)
//
// Exit 0 = done · 1 = failed (the reason on stderr) · 2 = usage error.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Workspace manifest per published package: `draftmesh` alone. */
export const MANIFEST_PATHS = {
  draftmesh: "apps/daemon/package.json",
};

/**
 * The GitHub repository `draftmesh` is released from (owner/name);
 * `release-npm.sh` opens its bump PR against it.
 */
export const REPO_SLUG = "GordoLabs/draftmesh_oss";

/**
 * The first open-source draftmesh version: no 0.x release. `release-npm.sh`
 * refuses to publish below it (its own copy of this value is held equal by
 * test/scripts/npm-release-plan.test.ts).
 */
export const FIRST_OSS_VERSION = "1.0.0";

const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SHA = /^[0-9a-f]{40}$/u;

/**
 * `X.Y.(Z+1)-dev.<run>.g<sha7>` — above the current stable, below the next
 * one, ordered by run number, and identical on a re-run of the same run.
 *
 * @param {string} base the manifest's stable `X.Y.Z`
 * @param {number} runNumber the CI pipeline number
 * @param {string} sha the full commit sha
 */
export function devVersion(base, runNumber, sha) {
  const match = STABLE.exec(base);
  if (match === null) throw new Error(`manifest version ${JSON.stringify(base)} is not a stable X.Y.Z`);
  if (!Number.isSafeInteger(runNumber) || runNumber < 1) throw new Error(`run number ${runNumber} is not a positive integer`);
  if (!SHA.test(sha)) throw new Error(`${JSON.stringify(sha)} is not a full lowercase commit sha`);
  // The `g` keeps an all-digit short sha a valid identifier (no leading zero
  // rule applies to alphanumerics) and marks it as a git hash.
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}-dev.${runNumber}.g${sha.slice(0, 7)}`;
}

// --- CLI ----------------------------------------------------------------------

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string[]} argv */
function main(argv) {
  const [command, ...rest] = argv;
  if (command === "set-version" && rest.length === 1) {
    for (const file of Object.values(MANIFEST_PATHS)) {
      const path = join(repoRoot, file);
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.version = rest[0];
      writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    return 0;
  }
  process.stderr.write("Usage: npm-release-plan.mjs set-version <v>\n");
  return 2;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
