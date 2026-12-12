// ---------------------------------------------------------------------------
// Optional packages (Phase 7, p7-interfaces §4).
//
// The published `draftmesh` bundle leaves a few packages external and declares
// them as OPTIONAL peer dependencies (apps/daemon/optional-packages.mjs): npm
// does not install them, so a feature that needs one must load it lazily and,
// when it is absent, say which package to install instead of crashing.
//
// Every site goes through `importOptional` with a STRING-LITERAL `import()` in
// its thunk, so esbuild records the edge and keeps the package (and the chunk
// that imports it) off the static path of the CLI.
// ---------------------------------------------------------------------------

export class OptionalModuleMissingError extends Error {
  readonly code = "optional_module_missing" as const;
  readonly packageName: string;
  readonly feature: string;

  constructor(packageName: string, feature: string, options?: { cause?: unknown }) {
    super(
      `${feature} needs the optional package ${packageName}, which is not installed. ` +
        `Install it beside DraftMesh: npm i -g ${packageName}` +
        ` (or npm i ${packageName} in the project that runs DraftMesh).`,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "OptionalModuleMissingError";
    this.packageName = packageName;
    this.feature = feature;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True iff `err` is Node's "module not found" error naming exactly `packageName`
 * as the missing package (ESM: `Cannot find package 'x'`; CJS: `Cannot find
 * module 'x'`, or a subpath of it). A missing transitive dependency of an
 * installed package names a different package, so it is NOT a match.
 */
export function isMissingPackage(err: unknown, packageName: string): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  const name = escapeRegExp(packageName);
  if (code === "ERR_MODULE_NOT_FOUND") {
    return new RegExp(`Cannot find package '${name}'`).test(err.message);
  }
  if (code === "MODULE_NOT_FOUND") {
    return new RegExp(`Cannot find module '${name}(/[^']*)?'`).test(err.message);
  }
  return false;
}

/**
 * Runs `load()`; maps a missing `packageName` to `OptionalModuleMissingError`
 * and rethrows anything else unchanged. `load` must contain a string-literal
 * `import()` (of the package, or of a workspace module that imports it).
 */
export async function importOptional<T>(packageName: string, feature: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (isMissingPackage(err, packageName)) throw new OptionalModuleMissingError(packageName, feature, { cause: err });
    throw err;
  }
}
