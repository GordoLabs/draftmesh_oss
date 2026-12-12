// ---------------------------------------------------------------------------
// @draftmesh/store-fs — the local folder store (`file:<path>` and
// `temp:/<path>`), the default store of a bare `draftmesh start`. Implements
// FsAdapterModule (p3-interfaces §4.1, §5).
// ---------------------------------------------------------------------------

import type { FsOpenInput, OpenedStore } from "@draftmesh/store-kit";
import { createFsStore } from "./fs-store.js";
import type { FsStoreTestOptions } from "./fs-store.js";
import { createWorkingTreeScanner } from "./scan.js";

export { FILESYSTEM_AUTHOR } from "./fs-store.js";
export type { FsBackend, FsStoreTestOptions } from "./fs-store.js";
export * from "./scan-types.js";

/** The scanner a store uses when the caller names none (a test may pass null: no adoption of outside edits). */
// A9 (fs-adopt): default scanner — the real working-tree scanner (src/scan.ts), a fresh one per store.
const DEFAULT_SCANNER = createWorkingTreeScanner;
// A9 (fs-adopt): default watch — the watcher comes from the scanner's watch; it starts unless `watch === false`.
const DEFAULT_WATCH = true;

export function openFsStore(input: FsOpenInput): Promise<OpenedStore> {
  return createFsStore({ ...input, watch: input.watch ?? DEFAULT_WATCH }, {}, DEFAULT_SCANNER());
}

export function openFsStoreForTest(input: FsOpenInput, test: FsStoreTestOptions): Promise<OpenedStore> {
  return createFsStore({ ...input, watch: input.watch ?? DEFAULT_WATCH }, test, DEFAULT_SCANNER());
}
