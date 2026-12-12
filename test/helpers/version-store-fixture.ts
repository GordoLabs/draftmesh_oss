// ---------------------------------------------------------------------------
// The shared version-store test fixture (#1407 wave E unit 2): a working
// in-memory `VersionBackend` (`createMemoryVersionStore` — no Docker, no temp
// dir, nothing to clean up; it passes the same contract cases as the Postgres
// backend, `version-backend-contract.ts`).
//
// Seeding: the git fixture seeded with a snapshot-staging call the version
// store never had. `seedSnapshot` is its replacement: one `commit` whose tree is
// exactly `files` (paths live at the head and absent from `files` are deleted).
// ---------------------------------------------------------------------------

import { ulid } from "ulid";
import type { CommitInput, FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { createMemoryVersionStore } from "./memory-version-backend.js";
import type { MemoryVersionStoreOptions } from "./memory-version-backend.js";
import type { ContractBackend } from "./version-backend-contract.js";

/** A fixture backend: the seam plus the version store's own surface. */
export type FixtureBackend = ContractBackend & {
  readonly tenantId: string;
  readonly workspaceId: string;
  /** Always null: the in-memory backend keeps no commit hook. */
  readonly commitHook: null;
};

/**
 * One in-memory backend under fresh ids — for a test that needs a single
 * workspace's backend. Nothing to clean up.
 */
export function createTestVersionBackend(
  opts: MemoryVersionStoreOptions & { tenantId?: string; workspaceId?: string } = {}
): FixtureBackend {
  const { tenantId = ulid(), workspaceId = ulid(), ...storeOpts } = opts;
  return createMemoryVersionStore(storeOpts).backendFor(tenantId, workspaceId);
}

export interface SeedOptions {
  message?: string;
  author?: CommitInput["author"];
  kind?: CommitInput["kind"];
}

const SEED_AUTHOR = { name: "Seed", email: "seed@example.com" };

/**
 * Seed a snapshot: one commit whose resulting tree is exactly `files`, so every path live at the
 * head and absent from `files` is deleted. Returns the commit id (the
 * `versionId` a doc store answers for it).
 */
export async function seedSnapshot(
  backend: VersionBackend,
  files: Record<string, FileContent>,
  opts: SeedOptions = {}
): Promise<string> {
  const tip = await backend.head();
  const include = (p: string): boolean => !Object.hasOwn(files, p);
  const live =
    tip === null
      ? []
      : backend.blobOids !== undefined
        ? [...(await backend.blobOids(tip, { include })).keys()]
        : Object.keys(await backend.snapshot(tip, { include }));
  return backend.commit({
    files,
    deletePaths: live.filter((p) => !Object.hasOwn(files, p)),
    message: opts.message ?? "seed",
    author: opts.author ?? SEED_AUTHOR,
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
  });
}
