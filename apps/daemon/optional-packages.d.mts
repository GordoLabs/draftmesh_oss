export interface OptionalPackage {
  /** npm package name; esbuild externalizes it and every subpath of it. */
  name: string;
  /** What it turns on, as the install hint words it: "the S3 store (s3:// store URLs)". */
  feature: string;
}
export declare const OPTIONAL_PACKAGES: readonly OptionalPackage[];
export declare const OPTIONAL_PACKAGE_NAMES: readonly string[];
/** The version spec each workspace package.json declares for each optional package. Throws when two
 *  workspaces declare different specs, or when a listed package is declared by none. */
export declare function peerDependencyRanges(repoRoot: string): {
  peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional: true }>;
};
/** `npm i -g <name>` — the one install hint every message uses. */
export declare function installHint(name: string): string;
