export type PackageName = "draftmesh";
export type Channel = "dev" | "latest";

export declare const PACKAGES: readonly ["draftmesh"];
export declare const MANIFEST_PATHS: Record<PackageName, string>;
/** The GitHub repository (owner/name) that publishes draftmesh. */
export declare const REPO_SLUG: "GordoLabs/draftmesh_oss";
/** Every plan refuses a manifest below this version. */
export declare const FIRST_OSS_VERSION: "1.0.0";
/** Why this checkout must not build or publish (a git worktree, or under .claude/worktrees/), or null. */
export declare function checkoutRefusal(input: { root: string; gitDir: string; commonDir: string; dotGitIsDirectory?: boolean }): string | null;

export interface Published {
  gitHead: string | null;
}

export type PublishDecision =
  | { action: "publish" }
  | { action: "skip" }
  | { action: "fail"; message: string };

export interface PlannedChannel {
  channel: Channel;
  version: string;
  tag: Channel;
}

export interface PlanInput {
  event: "push" | "workflow_dispatch";
  ref: string;
  sha: string;
  runNumber: number;
  dispatchChannel?: string;
  armed: Record<Channel, boolean>;
  onMain: boolean;
  manifests: Record<PackageName, string>;
  previousManifests: Record<PackageName, string | null> | null;
  published: (pkg: string, version: string) => Published | null;
}

export declare function devVersion(base: string, runNumber: number, sha: string): string;
export declare function publishDecision(input: {
  pkg: string;
  version: string;
  sha: string;
  published: Published | null;
}): PublishDecision;
export declare const TAG_WAIT_MS: number;
/** Null once every package at `version` carries `sha`; otherwise why not (absent versions are waited for up to `waitMs`). */
export declare function tagReady(input: {
  version: string;
  sha: string;
  published: (pkg: string, version: string) => Published | null;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => unknown;
}): string | null;
export declare function planChannels(input: PlanInput): { channels: PlannedChannel[]; notes: string[] };
