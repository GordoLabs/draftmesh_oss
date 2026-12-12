export interface PackageBundleResult {
  metafile: import("esbuild").Metafile;
  /** absolute path of <outdir>/draftmesh-cli.mjs */
  cliEntry: string;
  /** absolute output paths of the chunks holding oss/start.ts, oss/agent-cli.ts, oss/init.ts (those present) */
  commandChunks: string[];
  /** formatted esbuild warnings */
  warnings: string[];
}
/** The one esbuild invocation for the package. Working directory: the repo root. */
export declare function bundlePackage(opts: {
  outdir: string;
  version: string;
  commit: string | null;
  /** default true: any esbuild warning throws (the existing build rule). */
  failOnWarnings?: boolean;
}): Promise<PackageBundleResult>;
