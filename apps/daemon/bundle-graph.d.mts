export interface MetaImport { path: string; kind: string; external?: boolean }
export interface MetaOutput { imports: MetaImport[]; inputs: Record<string, unknown>; entryPoint?: string }
export interface MetafileLike { outputs: Record<string, MetaOutput> }
export interface GraphViolation {
  rule: "static-optional" | "cli-not-light" | "unknown-external" | "stale-optional";
  detail: string;
  chain: string[];
}
export interface CheckPackageGraphOptions {
  /** output path of draftmesh-cli.mjs */
  cliEntry: string;
  /** outputs containing oss/start.ts, oss/agent-cli.ts, oss/init.ts (those present) */
  commandChunks: string[];
  /** OPTIONAL_PACKAGE_NAMES */
  optional: readonly string[];
  /** HOST_INPUT_PATTERN */
  hostInputPattern: RegExp;
  /** esbuild's working directory; metafile output keys are relative to it. Default process.cwd(). */
  absWorkingDir?: string;
}

/** node:* or a bare Node builtin name (module.isBuiltin). */
export declare function isBuiltinSpecifier(spec: string): boolean;
/** The package name of a bare specifier: "@aws-sdk/client-s3/x" → "@aws-sdk/client-s3", "pg/lib" → "pg". */
export declare function packageOf(spec: string): string;
/** Output files reachable from roots through kind "import-statement" edges between outputs. */
export declare function staticClosure(meta: MetafileLike, roots: readonly string[]): Set<string>;
/** The output whose inputs contain an input path ending with suffix, or null. */
export declare function outputContaining(meta: MetafileLike, inputSuffix: string): string | null;
/** Shortest chain of outputs (import-statement edges) from any root to target, for messages. */
export declare function staticChain(meta: MetafileLike, roots: readonly string[], target: string): string[];
/** All four rules (p7-interfaces §5.3). */
export declare function checkPackageGraph(meta: MetafileLike, opts: CheckPackageGraphOptions): GraphViolation[];
export declare const HOST_INPUT_PATTERN: RegExp;
export declare function formatViolation(v: GraphViolation): string;
