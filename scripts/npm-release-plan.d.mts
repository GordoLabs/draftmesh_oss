export type PackageName = "draftmesh";

export declare const MANIFEST_PATHS: Record<PackageName, string>;
/** The GitHub repository (owner/name) draftmesh is released from. */
export declare const REPO_SLUG: "GordoLabs/draftmesh_oss";
/** Nothing below this version is published. */
export declare const FIRST_OSS_VERSION: "1.0.0";

/** `X.Y.(Z+1)-dev.<run>.g<sha7>`; `runNumber` is the CI pipeline number. */
export declare function devVersion(base: string, runNumber: number, sha: string): string;
