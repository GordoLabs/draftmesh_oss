// ---------------------------------------------------------------------------
// The packages the published `draftmesh` bundle leaves external and the
// package declares as OPTIONAL peer dependencies (Phase 7, p7-interfaces §3).
//
// Each one serves an opt-in feature. npm does not install optional peers, so
// `npm i -g draftmesh` pulls only the tarball; a user who turns a feature on
// installs its package beside DraftMesh (`installHint`). The bundle graph check
// (bundle-graph.mjs) keeps every one of them off the static path of the CLI and
// its command chunks, and flags any entry that no output imports any more.
//
// `@huggingface/transformers` (semantic search) was in the initial list but is
// not here: no workspace depends on it at HEAD and the semantic runtime was
// retired (#1407), so the entry would be stale. `esbuild` (HTML documents that load
// scripts) is dropped for the same reason: no daemon source imports it at HEAD (there is no
// doc-frame route), so the stale-optional rule flags it.
// ---------------------------------------------------------------------------

import * as fs from "node:fs";
import * as path from "node:path";

/** @type {readonly import("./optional-packages.d.mts").OptionalPackage[]} */
export const OPTIONAL_PACKAGES = Object.freeze([
  Object.freeze({ name: "pg", feature: "the Postgres store (postgres:// store URLs)" }),
  Object.freeze({ name: "@aws-sdk/client-s3", feature: "the S3 store (s3:// store URLs)" }),
  Object.freeze({ name: "@workos-inc/node", feature: "WorkOS sign-in (auth.provider workos)" }),
  Object.freeze({ name: "pdfkit", feature: "PDF export" }),
]);

/** @type {readonly string[]} */
export const OPTIONAL_PACKAGE_NAMES = Object.freeze(OPTIONAL_PACKAGES.map((p) => p.name));

/** The dependency fields a workspace declares a runtime need in. devDependencies are tooling only. */
const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/**
 * The workspace package globs in pnpm-workspace.yaml (`- "packages/*"` lines).
 * Only `dir/*` and plain `dir` entries are supported, which is all this repo uses.
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
function workspaceGlobs(repoRoot) {
  const text = fs.readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const globs = [];
  let inPackages = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/u, "").trimEnd();
    if (line.trim() === "") continue;
    if (/^\S/u.test(line)) {
      inPackages = /^packages\s*:/u.test(line);
      continue;
    }
    if (!inPackages) continue;
    const match = /^\s*-\s*["']?([^"']+?)["']?\s*$/u.exec(line);
    if (match !== null) globs.push(match[1]);
  }
  return globs;
}

/**
 * Every workspace package.json path, the root's first, in a stable order.
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
function workspaceManifests(repoRoot) {
  const manifests = [path.join(repoRoot, "package.json")];
  for (const glob of workspaceGlobs(repoRoot)) {
    if (glob.startsWith("!")) continue;
    if (glob.endsWith("/*")) {
      const dir = path.join(repoRoot, glob.slice(0, -2));
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const manifest = path.join(dir, entry.name, "package.json");
        if (fs.existsSync(manifest)) manifests.push(manifest);
      }
    } else if (!glob.includes("*")) {
      const manifest = path.join(repoRoot, glob, "package.json");
      if (fs.existsSync(manifest)) manifests.push(manifest);
    } else {
      throw new Error(`pnpm-workspace.yaml: unsupported package glob ${glob}`);
    }
  }
  return manifests;
}

/**
 * @param {string} repoRoot
 * @returns {{ peerDependencies: Record<string, string>, peerDependenciesMeta: Record<string, { optional: true }> }}
 */
export function peerDependencyRanges(repoRoot) {
  /** @type {Map<string, Array<{ where: string, spec: string }>>} */
  const declared = new Map(OPTIONAL_PACKAGE_NAMES.map((name) => [name, []]));
  for (const manifestPath of workspaceManifests(repoRoot)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const where = path.relative(repoRoot, path.dirname(manifestPath)).replaceAll("\\", "/") || ".";
    for (const field of DEPENDENCY_FIELDS) {
      const deps = manifest[field];
      if (deps === null || typeof deps !== "object") continue;
      for (const name of OPTIONAL_PACKAGE_NAMES) {
        const spec = deps[name];
        if (typeof spec !== "string") continue;
        if (spec.startsWith("workspace:")) {
          throw new Error(`${name}: ${where} declares a workspace: spec (${spec}); an optional package needs a published range`);
        }
        declared.get(name)?.push({ where, spec });
      }
    }
  }

  /** @type {Record<string, string>} */
  const peerDependencies = {};
  /** @type {Record<string, { optional: true }>} */
  const peerDependenciesMeta = {};
  for (const name of OPTIONAL_PACKAGE_NAMES) {
    const found = declared.get(name) ?? [];
    if (found.length === 0) throw new Error(`${name} is listed as optional but no workspace depends on it`);
    const specs = new Set(found.map((d) => d.spec));
    if (specs.size > 1) {
      throw new Error(
        `${name}: workspaces declare different versions: ${found.map((d) => `${d.where} ${d.spec}`).join(", ")}`
      );
    }
    peerDependencies[name] = found[0].spec;
    peerDependenciesMeta[name] = { optional: true };
  }
  return { peerDependencies, peerDependenciesMeta };
}

/**
 * @param {string} name
 * @returns {string}
 */
export function installHint(name) {
  return `npm i -g ${name}`;
}
