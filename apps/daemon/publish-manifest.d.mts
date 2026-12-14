/** The oldest Node the published package runs on (p7-interfaces §1). */
export declare const NODE_FLOOR: "24.11.0";
/** Release lines above NODE_FLOOR that still lack what it needs: [major, first working minor]. */
export declare const NODE_FLOOR_GAPS: Array<[number, number]>;
/** The repository npm trusted publishing checks (p7-interfaces §1). */
export declare const REPOSITORY_URL: "git+https://github.com/GordoLabs/draftmesh_oss.git";
/** The repository's browsable https URL (`git+https://…/<repo>.git` → `https://…/<repo>`). */
export declare function repositoryWebUrl(repositoryUrl?: string): string;
/** The README as published: relative links and images made absolute to the repository at `ref` (default `main`). */
export declare function publishedReadme(markdown: string, options?: { repositoryUrl?: string; ref?: string }): string;
/** Source for a published bin's first statement: exit 1, by name, below `floor` or inside a gap. */
export declare function nodeFloorGate(floor?: string, gaps?: Array<[number, number]>): string;
/** Source for the bin's sqlite ExperimentalWarning filter (the quiet-sqlite-warning.ts predicate, inlined). */
export declare function sqliteWarningFilter(): string;

export interface PeerRanges {
  peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional: true }>;
}

export interface PublishedManifest {
  name: "draftmesh";
  version: string;
  description: string;
  license: "Apache-2.0";
  repository: { type: "git"; url: string; directory: "apps/daemon" };
  type: "module";
  bin: { draftmesh: "bin/draftmesh.js" };
  files: string[];
  engines: { node: string };
  /** Empty: the bundle flattens what it uses; the externals are optional peers. */
  dependencies: Record<string, never>;
  peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional: true }>;
  /** The commit the bundle was built from (#672): npm records it from the packed tarball. */
  gitHead?: string;
}

export declare function publishedManifest(input: {
  version: string;
  files: string[];
  gitHead?: string;
  peer: PeerRanges;
}): PublishedManifest;
