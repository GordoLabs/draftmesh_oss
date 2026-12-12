// ---------------------------------------------------------------------------
// Pure checks over an esbuild metafile for the published package bundle
// (Phase 7, p7-interfaces §5.1 and §5.3). No I/O.
//
// Metafile output keys, and the `path` of an import between outputs, are
// relative to esbuild's working directory. checkPackageGraph resolves them
// against `absWorkingDir` (default: process.cwd()) so it can be handed the
// absolute paths package-bundle.mjs returns. Inputs stay relative and are
// matched by their relative path.
// ---------------------------------------------------------------------------

import { isBuiltin } from "node:module";
import * as path from "node:path";

/** Host code the CLI entry's static closure must never contain (rule 2). */
export const HOST_INPUT_PATTERN =
  /(^|\/)(apps\/daemon\/src\/(oss|host|routes)\/|apps\/server\/src\/|packages\/stores\/)/;

const STATIC_KIND = "import-statement";

/**
 * @param {string} spec
 * @returns {boolean}
 */
export function isBuiltinSpecifier(spec) {
  return spec.startsWith("node:") || isBuiltin(spec);
}

/**
 * @param {string} spec
 * @returns {string}
 */
export function packageOf(spec) {
  const parts = spec.split("/");
  if (spec.startsWith("@") && parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

/**
 * @param {import("./bundle-graph.d.mts").MetafileLike} meta
 * @param {string} from
 * @returns {string[]} the outputs `from` imports with a static import statement
 */
function staticEdges(meta, from) {
  const output = meta.outputs[from];
  if (output === undefined) return [];
  return output.imports
    .filter((imp) => imp.kind === STATIC_KIND && imp.external !== true && meta.outputs[imp.path] !== undefined)
    .map((imp) => imp.path);
}

/**
 * @param {import("./bundle-graph.d.mts").MetafileLike} meta
 * @param {readonly string[]} roots
 * @returns {Set<string>}
 */
export function staticClosure(meta, roots) {
  const seen = new Set();
  const queue = roots.filter((root) => meta.outputs[root] !== undefined);
  for (const root of queue) seen.add(root);
  while (queue.length > 0) {
    const next = /** @type {string} */ (queue.shift());
    for (const target of staticEdges(meta, next)) {
      if (seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
    }
  }
  return seen;
}

/**
 * @param {import("./bundle-graph.d.mts").MetafileLike} meta
 * @param {string} inputSuffix
 * @returns {string | null}
 */
export function outputContaining(meta, inputSuffix) {
  const suffix = inputSuffix.replaceAll("\\", "/");
  for (const [file, output] of Object.entries(meta.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      const normalized = input.replaceAll("\\", "/");
      if (normalized === suffix || normalized.endsWith(suffix.startsWith("/") ? suffix : `/${suffix}`)) return file;
    }
  }
  return null;
}

/**
 * @param {import("./bundle-graph.d.mts").MetafileLike} meta
 * @param {readonly string[]} roots
 * @param {string} target
 * @returns {string[]}
 */
export function staticChain(meta, roots, target) {
  /** @type {Map<string, string | null>} */
  const parent = new Map();
  const queue = [];
  for (const root of roots) {
    if (meta.outputs[root] === undefined || parent.has(root)) continue;
    parent.set(root, null);
    queue.push(root);
  }
  while (queue.length > 0) {
    const next = /** @type {string} */ (queue.shift());
    if (next === target) {
      const chain = [];
      for (let at = /** @type {string | null} */ (next); at !== null; at = parent.get(at) ?? null) chain.unshift(at);
      return chain;
    }
    for (const edge of staticEdges(meta, next)) {
      if (parent.has(edge)) continue;
      parent.set(edge, next);
      queue.push(edge);
    }
  }
  return [];
}

/**
 * The metafile with every output key and every between-output import path
 * made absolute against `absWorkingDir`.
 *
 * @param {import("./bundle-graph.d.mts").MetafileLike} meta
 * @param {string} absWorkingDir
 * @returns {import("./bundle-graph.d.mts").MetafileLike}
 */
function absolutize(meta, absWorkingDir) {
  /** @type {Record<string, import("./bundle-graph.d.mts").MetaOutput>} */
  const outputs = {};
  for (const [file, output] of Object.entries(meta.outputs)) {
    outputs[path.resolve(absWorkingDir, file)] = {
      ...output,
      imports: output.imports.map((imp) =>
        imp.external === true ? imp : { ...imp, path: path.resolve(absWorkingDir, imp.path) }
      ),
    };
  }
  return { outputs };
}

/**
 * @param {import("./bundle-graph.d.mts").MetafileLike} rawMeta
 * @param {import("./bundle-graph.d.mts").CheckPackageGraphOptions} opts
 * @returns {import("./bundle-graph.d.mts").GraphViolation[]}
 */
export function checkPackageGraph(rawMeta, opts) {
  const absWorkingDir = opts.absWorkingDir ?? process.cwd();
  const meta = absolutize(rawMeta, absWorkingDir);
  const cliEntry = path.resolve(absWorkingDir, opts.cliEntry);
  const commandChunks = opts.commandChunks.map((chunk) => path.resolve(absWorkingDir, chunk));
  const optional = new Set(opts.optional);
  /** @type {import("./bundle-graph.d.mts").GraphViolation[]} */
  const violations = [];

  // Rule 1: nothing on the static path of the CLI or a command imports a
  // non-builtin external statically.
  const commandRoots = [cliEntry, ...commandChunks];
  for (const file of [...staticClosure(meta, commandRoots)].sort()) {
    for (const imp of meta.outputs[file].imports) {
      if (imp.kind !== STATIC_KIND || imp.external !== true || isBuiltinSpecifier(imp.path)) continue;
      violations.push({
        rule: "static-optional",
        detail: `${packageOf(imp.path)} is imported statically (${imp.path}) on the static path of a command`,
        chain: [...staticChain(meta, commandRoots, file), imp.path],
      });
    }
  }

  // Rule 2: the CLI entry's own static closure carries no host code.
  for (const file of [...staticClosure(meta, [cliEntry])].sort()) {
    for (const input of Object.keys(meta.outputs[file].inputs)) {
      if (!opts.hostInputPattern.test(input.replaceAll("\\", "/"))) continue;
      violations.push({
        rule: "cli-not-light",
        detail: `host input ${input} is in the CLI entry's static closure`,
        chain: [...staticChain(meta, [cliEntry], file), input],
      });
    }
  }

  // Rules 3 and 4: every external is a builtin or listed; every listed name is used.
  /** @type {Set<string>} */
  const usedOptional = new Set();
  for (const file of Object.keys(meta.outputs).sort()) {
    for (const imp of meta.outputs[file].imports) {
      if (imp.external !== true || isBuiltinSpecifier(imp.path)) continue;
      const name = packageOf(imp.path);
      if (optional.has(name)) {
        usedOptional.add(name);
        continue;
      }
      violations.push({
        rule: "unknown-external",
        detail: `${name} is left external (${imp.path}, ${imp.kind}) but is not an optional package`,
        chain: [file, imp.path],
      });
    }
  }
  for (const name of opts.optional) {
    if (usedOptional.has(name)) continue;
    violations.push({
      rule: "stale-optional",
      detail: `${name} is listed as optional but no output imports it`,
      chain: [],
    });
  }
  return violations;
}

/**
 * @param {import("./bundle-graph.d.mts").GraphViolation} v
 * @returns {string}
 */
export function formatViolation(v) {
  const chain = v.chain.length > 0 ? `\n    via ${v.chain.join(" -> ")}` : "";
  return `[${v.rule}] ${v.detail}${chain}`;
}
