// The local folder store through the shared store contracts with adoption ON:
// the default (real) scanner and the watcher running, exactly as `draftmesh
// start` opens it. Every case's cleanup proves DraftMesh's own writes were
// never adopted back: the log holds zero commits authored "filesystem".
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect } from "vitest";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import type { LogPage } from "@draftmesh/engine/version/backend";
import type { OpenedStore } from "@draftmesh/store-kit";
import { FILESYSTEM_AUTHOR, openFsStore } from "@draftmesh/store-fs";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const capabilities = new Set<BackendCapability>([
  "blob-address",
  "stage-blob",
  "ancestry",
  "version-index",
  "resolve-token",
  "tombstones",
]);

/** Every commit on main authored by "filesystem" (paged to the root). */
async function filesystemCommits(store: OpenedStore): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: LogPage = await store.backend.log({ limit: 200, cursor });
    for (const e of page.entries) {
      if (e.authorEmail === FILESYSTEM_AUTHOR.email || e.authorName === FILESYSTEM_AUTHOR.name) {
        out.push(`${e.id} ${e.message ?? ""}`);
      }
    }
    if (page.nextCursor === null) return out;
    cursor = page.nextCursor;
  }
}

const opened: Array<{ store: OpenedStore; dir: string }> = [];

describeStoreContracts({
  name: "fs (adoption on: real scanner + watcher)",
  capabilities,
  async fresh() {
    const dir = await mkdtemp(join(tmpdir(), "dm-fs-adopting-contract-"));
    const workspaceId = ulid();
    const store = await openFsStore({
      root: dir,
      durable: true,
      ctx: { workspaceId, workspaceName: "contract", env: {}, log: () => {} },
    });
    opened.push({ store, dir });
    return { scope: dir, workspaceId, backend: store.backend };
  },
  async cleanup() {
    const all = opened.splice(0);
    const adopted: string[] = [];
    try {
      for (const { store } of all) adopted.push(...(await filesystemCommits(store)));
    } finally {
      for (const { store, dir } of all) {
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
    expect(adopted, "DraftMesh's own writes were adopted back as filesystem commits").toEqual([]);
  },
});
