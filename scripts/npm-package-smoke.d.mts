export declare const ALLOWED_FILE: RegExp;
export declare const REQUIRED_FILES: readonly string[];
export declare const TARBALL_BUDGET_BYTES: number;
export declare const UNPACKED_BUDGET_BYTES: number;
export declare const MAX_FILES: number;
export declare const INSTALL_SIZE_BUDGET_BYTES: number;
/** The whole runtime section's budget: under five minutes. */
export declare const RUNTIME_BUDGET_MS: number;
/** `>=` + NODE_FLOOR (p7-interfaces §1). */
export declare const ENGINES_NODE: string;
export declare const FORBIDDEN_CONTENT: readonly string[];

/** Every way a packed `draftmesh` breaks the contract, one line each. */
export declare function packageViolations(input: {
  /** The tarball's entries relative to `package/`. */
  files: { path: string; size: number; text: string }[];
  tarballBytes: number;
  version: string;
  /** When given, the manifest's gitHead must equal it. */
  commit?: string;
  /** Defaults to the parsed `package.json` among `files`. */
  manifest?: Record<string, unknown>;
  /** dev → X.Y.Z-dev.N.g<sha7>; latest → X.Y.Z. */
  channel?: string;
  /** Absolute build paths that must not leak into a bundle. */
  buildRoots?: string[];
}): string[];

export interface SmokeOptions {
  registry: boolean;
  withOptional: boolean;
  version?: string;
  commit?: string;
  channel?: "dev" | "latest";
  tgz?: string;
  tag?: string;
}

/** Thrown by parseArgs on any argument outside the contract; the CLI maps it to exit 2. */
export declare class SmokeUsageError extends Error {}

/** The release contract; throws SmokeUsageError (never exits). */
export declare function parseArgs(argv: readonly string[]): SmokeOptions;

/** The origin `draftmesh start` announces ("DraftMesh is running at http://127.0.0.1:<port>"), or null. */
export declare function runningOrigin(line: string): string | null;
/** The `dm_agt_` token `draftmesh agent add` printed, or null. */
export declare function agentToken(stdout: string): string | null;
/** The `…/cli/authorize?…` link `draftmesh login --no-browser` printed, or null. */
export declare function approvalUrl(stdout: string): string | null;

/** A stand-in HTTPS proxy on 127.0.0.1 that records each CONNECT host and refuses it. */
export declare function startStubProxy(): Promise<{ url: string; connects: string[]; close: () => Promise<void> }>;
