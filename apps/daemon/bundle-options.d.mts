import type { BuildOptions } from "esbuild";

export declare const PDFKIT: "pdfkit";

/** The packages a bundle never flattens: OPTIONAL_PACKAGE_NAMES (p7-interfaces §3). */
export declare const PACKAGE_EXTERNALS: string[];

/** @deprecated Use PACKAGE_EXTERNALS. */
export declare const DAEMON_EXTERNALS: string[];

export declare const NODE_BUNDLE_OPTIONS: BuildOptions;

/** #1642: the block-table worker entry (repo-root relative) and its name beside the host bundle. */
export declare const BLOCK_TABLE_WORKER: { entry: string; name: "block-table-worker.mjs" };

export declare function findUnsafePackageLoad(text: string): string | null;

export declare function findInlinedExternals(metafile: { inputs: Record<string, unknown> }, externals: string[]): string[];

export declare const CLI_BUNDLE_NAME: "draftmesh-cli.mjs";

export declare const CLI_FILE_PATTERN: RegExp;

export declare function lightCliViolations(
  cliFiles: Array<{ name: string; text: string }>,
  binText: string
): string[];

/** The top-level names a previous build leaves behind (p7-interfaces §2). */
export declare const BUILD_ENTRIES: readonly string[];

/** Why the build may not empty `outDir`, or null when it may. */
export declare function outDirRefusal(opts: {
  outDir: string;
  overridden: boolean;
  repoRoot: string;
  packageRoot: string;
  homeDir: string;
  tmpDir: string;
  exists: (p: string) => boolean;
  list: (p: string) => string[];
  pathApi?: typeof import("node:path");
}): string | null;
