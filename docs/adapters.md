# Writing a storage adapter

A storage adapter decides where a workspace's documents and their history live: memory, a local
folder, an S3 bucket, a GitHub repository, or Postgres. This page covers how to write one. The
specification is two executable contracts. The in-memory store is the worked example.

## 1. What an adapter is

- DraftMesh keeps versioned documents through one seam, the `VersionBackend` interface in
  [`packages/engine/src/version/backend.ts`](../packages/engine/src/version/backend.ts). An adapter
  implements that interface, and that is the whole job.
- Everything above the seam is shared and is never reimplemented per adapter: comments and other
  markers, approvals, write gates, history and the document store. The shared document store,
  `createBackendDocStore` in
  [`apps/server/src/docs/backend-doc-store.ts`](../apps/server/src/docs/backend-doc-store.ts), wraps
  any backend.
- Adapters live in `packages/stores/<name>`. Each one is its own workspace package
  (`@draftmesh/store-<name>`). The pnpm workspace already includes `packages/stores/*`. The existing
  packages are `memory`, `kit`, `fs`, `s3`, `github` and `postgres`.
- A new package copies the shape of
  [`packages/stores/memory/package.json`](../packages/stores/memory/package.json): private,
  Apache-2.0, `"type": "module"`, and `exports` pointing at TypeScript source.

There are two ways to build one:

- **Implement `VersionBackend` directly**, as the memory store and the Postgres store do.
- **Write a persistence layer for the store kit.** `createCommitGraphBackend` in
  [`packages/stores/kit/src/commit-graph.ts`](../packages/stores/kit/src/commit-graph.ts) gives you
  the memory store's semantics over a `CommitGraphLayer`: content-addressed blobs, immutable commit
  objects, and a HEAD moved by compare-and-set. The `fs` and `s3` stores are each a layer plus hooks.
  If your medium can store immutable objects and do one atomic compare-and-set, this is the shorter
  path.

## 2. Contract 1: VersionBackend

`VersionBackend` has **six required methods**. Every other member is optional (it carries a `?`). A
caller that finds an optional member absent falls back to a required one, or the feature that needs it
is off.

| Required method | What it does |
|---|---|
| `commit` | Write files and deletes as one new version on `main`, and return its id |
| `log` | Page through history, newest first |
| `diff` | List the paths that differ between two versions |
| `head` | The tip version id of a ref, or null in an empty workspace |
| `snapshot` | Every file's content at a version |
| `parentOf` | The parent of a ref's tip, or null at the root |

The signatures, copied from the interface:

```ts
// from packages/engine/src/version/backend.ts
export interface VersionBackend {
  commit(input: CommitInput): Promise<string>;
```

```ts
// from packages/engine/src/version/backend.ts
  log(opts?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage>;
```

```ts
// from packages/engine/src/version/backend.ts
  diff(
    refA: string,
    refB: string
  ): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]>;
```

```ts
// from packages/engine/src/version/backend.ts
  /** Resolve the current tip object id of `ref` (default "main"). Returns null when the ref has no commits yet. */
  head(ref?: string): Promise<string | null>;
```

```ts
// from packages/engine/src/version/backend.ts
  snapshot(ref: string, opts?: SnapshotOptions): Promise<Record<string, FileContent>>;
```

```ts
// from packages/engine/src/version/backend.ts
  parentOf(ref?: string): Promise<string | null>;
```

`CommitInput` (in the same file) has three required fields and eight optional ones.

| `CommitInput` field | Required |
|---|---|
| `files` | yes |
| `message` | yes |
| `author` | yes |
| `committer` | no |
| `ref` | no |
| `deletePaths` | no |
| `kind` | no |
| `expectedHead` | no |
| `expectedDocuments` | no |
| `staged` | no |
| `expectedSources` | no |

### What the core cases require

`backendContractCases` in
[`packages/engine/src/version/backend-contract.ts`](../packages/engine/src/version/backend-contract.ts)
returns the cases as plain async functions with no test-runner dependency. Each case is named by a
letter. The core suite, which every adapter must pass, checks the following:

- **Empty workspace (A).** `head()` is null, `log()` is an empty page, and `parentOf()` is null.
  `snapshot("main")` rejects with an error whose `code` is `"NotFoundError"`
  (`VersionNotFoundError`).
- **Root commit (B).** `commit` returns an id matching the declared id pattern (ULID by default), and
  `head()` returns it. The log entry carries the message, author, committer and `createdAt`, truncated
  to the declared precision. Text comes back as a string and binary as exact bytes. The `include`
  filter limits a snapshot.
- **Later commits (C, O).** The committer passes through. `diff` answers `added`, `modified` and
  `deleted` for adjacent and non-adjacent versions. Reads at an older version see that version.
  `parentOf` names the previous tip.
- **Log paging (D).** Pages run newest first. `nextCursor` is the last entry of a full page, and the
  next page starts strictly older than it. `ref` sets where the walk starts. An unknown cursor throws
  `InvalidCursorError`, and an unknown `ref` gives an empty page.
- **Deletes and rewrites (E, G, H, H2, J2).** A delete removes the path from later versions only.
  Deleting an absent path is still a commit. Rewriting unchanged bytes still moves the head. Writing
  and deleting one path in a single commit is an overwrite. A path named like an `Object.prototype` key
  still works, and a folder can be replaced by a file.
- **Compare-and-set (I, I2).** `expectedHead` refuses with `HeadMovedError` when the tip has moved.
  `expectedDocuments` refuses with `DocumentMovedError` when a document's bytes no longer have the
  expected sha256. After a refusal no version lands and the head does not move.
- **Refusals (J).** Committing to a ref other than `main` is refused. Paths that are absolute or
  contain `..` are refused with an `invalid path` error.
- **Isolation (M).** Two workspaces in one scope never resolve each other's ids.
- **HEAD and bad tokens (P).** `HEAD` names the tip, and a token no commit can have is a typed miss.

Version ids are opaque. No case parses, compares or sorts them, and order comes only from `log()`.

### Capabilities and traits

The optional members are tested by opt-in suites. You declare the capabilities your backend has, and
`backendContractCases(capabilities)` adds those suites to the core.

| Capability | What it tests |
|---|---|
| `blob-address` | `pathOidAt`, `blobOids`, `readBlob`, `blobEntries` |
| `stage-blob` | `stageBlob` |
| `ancestry` | `ancestorWithin` |
| `version-index` | `versionsOf` from `DocVersionIndex` (a separate interface in `packages/engine/src/history/version-index.ts`) |
| `resolve-token` | `resolveVersionToken` on the backend's own ids |
| `alias` | `resolveVersionToken` over recorded aliases (the harness must supply `addAlias`) |
| `tombstones` | `tombstones` |
| `lineage` | `unreadableVersions`, `unreadablePathsAt`, `pathWall`, `renamedFrom` |

`ALL_BACKEND_CAPABILITIES` is the full set. Declare only what you implement. A capability case calls
the optional method and fails if it is absent.

`BackendContractTraits` declares facts that legitimately vary between adapters:

- `idPattern`: the shape of a commit id. The default is ULID. GitHub uses 40-hex.
- `timePrecisionMs`: how `createdAt` is truncated. The default is 1. GitHub uses 1000.
- `oidIsSha256`: whether blob ids are the sha256 of the bytes. The default is true. If false, the
  contract checks only that equal bytes give equal ids and that `readBlob` round-trips.

### The ordering rule

Never rely on directory-listing, object-listing, `Object.keys` or database order. When order matters,
sort explicitly by UTF-16 code unit with `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`. Never use
`localeCompare`. The contract never pins the order of snapshot keys. Your own tests should not pin it
either.

## 3. Contract 2: DocStore over your backend

The second contract checks the document store that runs on your backend. `docStoreContractCases()`
and `docStoreAssetContractCases()` in
[`packages/engine/src/docs/doc-store-contract.ts`](../packages/engine/src/docs/doc-store-contract.ts)
run against `createBackendDocStore({ backend, … })`. They cover create and read round-trips,
staleness codes, history and version reads, rollback as a new version, and principal-stamped markers.
They test the shared layer, but only your backend's answers can make them pass.

Some cases depend on capabilities:

- **Deleted files.** `createBackendDocStore` installs `restoreDeleted` and `listDeleted` only when the
  backend has `tombstones`. The delete cases marked "(when implemented)" return early on a store
  without them.
- **Stale reason.** `describeStoreContracts` sets `documentDeletedReason` exactly when you declare
  `tombstones`. A write against a deleted file then expects `staleReason: "document_deleted"`.
  Without it, the write expects `document_moved`.
- **Walled readers.** The cases for a reader outside the deleted-file set need a `walledReader`.
  `describeStoreContracts` does not supply one, so under it those cases pass without asserting
  anything.
- **Skipping a case.** `StoreContractTarget.docStore.skipDocStoreCases` skips a DocStore case by exact
  name, with a reason. It exists only for a case that needs a capability the target lacks. None of the
  stores in this repository uses it.

## 4. Worked example: the memory store

`@draftmesh/store-memory` is the reference backend. Its
[`src/index.ts`](../packages/stores/memory/src/index.ts) re-exports
[`src/memory-version-backend.ts`](../packages/stores/memory/src/memory-version-backend.ts), which holds
the implementation. It keeps rows in arrays and blobs in a per-tenant map, and it passes every
capability suite. It is also the store behind a path-less `temp:` workspace: the registry calls
`createMemoryVersionStore()` directly, so the memory store has no adapter module or loader entry.

It does not implement every optional member. `stageBlob` and the tombstone and lineage methods are
present, but `disabledPaths` is not. A contract for an optional member exists only where a capability
names it.

**One store, one backend per workspace.** The factory returns a store, and the store hands out a
backend per scope and workspace:

```ts
// from packages/stores/memory/src/memory-version-backend.ts
export interface MemoryVersionStore {
  /** The backend for one workspace (cached: the same object per tenant/workspace pair). */
  backendFor(tenantId: string, workspaceId: string): MemoryVersionBackend;
  /** Record a legacy git oid as an alias of `commitId` (the `version_alias` row, D11). */
  addAlias(tenantId: string, workspaceId: string, legacyOid: string, commitId: string): void;
  /** Number of distinct blobs held for `tenantId` (the object count a sealed store would hold). */
  blobCount(tenantId: string): number;
}
```

**Typed misses.** A ref that resolves to nothing throws `VersionNotFoundError`, which the contract
checks by its `code`:

```ts
// from packages/stores/memory/src/memory-version-backend.ts
    const resolveOrNull = (ref: string | undefined): CommitRow | null =>
      ref === undefined || ref === MAIN || ref === HEAD_ALIAS ? headRow() : commitByToken(ref);
    const resolve = (ref: string): CommitRow => {
      const found = resolveOrNull(ref);
      if (found === null) throw new VersionNotFoundError(ref);
      return found;
    };
```

**Explicit order.** The tree at a version is sorted by UTF-16 code unit, never left in insertion
order:

```ts
// from packages/stores/memory/src/memory-version-backend.ts
    const asOfTree = (seq: number): Array<{ path: string; version: VersionRow }> => {
      const out: Array<{ path: string; version: VersionRow }> = [];
      for (const doc of rows.documents) {
        const version = versionAsOf(doc, seq);
        if (version !== null) out.push({ path: doc.path, version });
      }
      out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return out;
    };
```

**Compare-and-set before anything lands.** `commit` checks both preconditions inside the critical
section and refuses before it records a row:

```ts
// from packages/stores/memory/src/memory-version-backend.ts
      const tip = headRow();
      if (input.expectedHead !== undefined && (tip?.id ?? null) !== input.expectedHead) {
        throw new HeadMovedError(input.expectedHead, tip?.id ?? null);
      }
```

**Its contract run.** Both contracts run over the memory store with every capability:

```ts
// from test/stores/memory.contract.test.ts
const store = createMemoryVersionStore();

describeStoreContracts({
  name: "memory",
  capabilities: ALL_BACKEND_CAPABILITIES,
  async fresh() {
    const scope = ulid();
    const workspaceId = ulid();
    return { scope, workspaceId, backend: store.backendFor(scope, workspaceId) };
  },
```

Run it with:

```sh
npx vitest run test/stores/memory.contract.test.ts
```

## 5. Running the contracts against your adapter

`describeStoreContracts` in
[`test/helpers/store-contracts.ts`](../test/helpers/store-contracts.ts) registers both suites for one
target. They are named `<name> — VersionBackend contract` and `<name> — DocStore contract`. Each
DocStore case gets a fresh workspace. Create `test/stores/<name>.contract.test.ts`:

```ts
import { ulid } from "ulid";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import { describeStoreContracts } from "../helpers/store-contracts.js";
import { openMyStore } from "@draftmesh/store-mystore";

const capabilities = new Set<BackendCapability>(["blob-address", "tombstones"]);
const opened: Array<{ close(): Promise<void> }> = [];

describeStoreContracts({
  name: "mystore",
  capabilities,
  async fresh() {
    const workspaceId = ulid();
    const store = await openMyStore({ workspaceId });
    opened.push(store);
    return { scope: "mystore-test", workspaceId, backend: store.backend };
  },
  async cleanup() {
    for (const store of opened.splice(0)) await store.close();
  },
});
```

- `fresh()` must return a new, empty, isolated workspace on every call. `scope` names the shared
  physical store the workspace lives in, such as a temp root, a bucket or a tenant.
- `workspaceIn(scope)` is optional. It gives case M a second workspace in the same scope.
- `addAlias` is required only if you declare `alias`.
- `cleanup()` runs after every test. Close pools, watchers and timers here, and remove temp
  directories.
- `traits` declares the id shape, time precision and blob addressing, if they differ from the
  defaults.

Run your suite with:

```sh
npx vitest run test/stores/<name>.contract.test.ts
```

A real adapter's run for comparison is
[`test/stores/fs.contract.test.ts`](../test/stores/fs.contract.test.ts). It runs the folder store twice,
once as `file:` and once as `temp:/<path>`:

```sh
npx vitest run test/stores/fs.contract.test.ts
```

**Adapters that need a container.** If your adapter needs Docker (a database or an object store),
put its contract run in a file named `*.docker.test.ts`, gated as follows:

```ts
import { describe } from "vitest";
import { dockerAvailable } from "../helpers/docker.js";

const docker = await dockerAvailable();

describe.skipIf(!docker)("@draftmesh/store-mystore contracts (Docker)", () => {
  // start the container in beforeAll, then call describeStoreContracts(...)
});
```

The default test run still collects these files and skips them when Docker is absent. See
[`test/stores/postgres.contract.docker.test.ts`](../test/stores/postgres.contract.docker.test.ts) and
[`test/stores/s3.contract.docker.test.ts`](../test/stores/s3.contract.docker.test.ts). If you can, also
write a Docker-free run against a fake client, as
[`test/stores/s3.contract.test.ts`](../test/stores/s3.contract.test.ts) does.

## 6. Wiring a scheme

A workspace's `store` string reaches an adapter in three steps:

1. **Parse.** `parseStoreUrl` in [`apps/daemon/src/oss/store-url.ts`](../apps/daemon/src/oss/store-url.ts)
   turns the string into a `StoreUrl`, checking syntax only. The schemes are `temp`, `file`, `s3`,
   `github` and `postgres`, and the `StoreUrl` union in
   [`apps/daemon/src/oss/types.ts`](../apps/daemon/src/oss/types.ts) is closed over them.
2. **Registry.** `createStoreRegistry` (same file) maps the scheme to a loader kind (`fs`, `s3`,
   `github` or `postgres`), loads the adapter module once per kind, and calls its open function with a
   `StoreOpenContext`. It also checks that no two workspaces claim the same location and derives the
   workspace's storage fact. A path-less `temp:` skips the loader and uses the memory store.
3. **Loader.** `storeLoaders()` in
   [`apps/daemon/src/oss/store-loaders.ts`](../apps/daemon/src/oss/store-loaders.ts) names each
   adapter package with a literal `import()`, so the published bundle can include it.

The module an adapter exports, and what its open returns, are typed in
[`packages/stores/kit/src/adapter.ts`](../packages/stores/kit/src/adapter.ts):

```ts
// from packages/stores/kit/src/adapter.ts
export interface OpenedStore {
  backend: VersionBackend;
  /** Release watchers, pools, timers, locks. Idempotent. Never deletes data. */
  close(): Promise<void>;
```

```ts
// from packages/stores/kit/src/adapter.ts
export interface StoreOpenContext {
  workspaceId: string;
  workspaceName: string;
  /** The process env as the daemon saw it (tests pass a literal). Adapters read credentials ONLY here. */
  env: Readonly<Record<string, string | undefined>>;
```

An open that cannot proceed throws `StoreOpenError` with a `StoreOpenFailure` reason, such as
`unreachable`, `unauthorized` or `misconfigured`.

**There is no third-party plugin loading.** The set of schemes is fixed in source. `StoreLoaders` is
a closed interface with exactly four members:

```ts
// from apps/daemon/src/oss/store-url.ts
export interface StoreLoaders {
  fs(): Promise<FsAdapterModule>;
  s3(): Promise<S3AdapterModule>;
  github(): Promise<GitHubAdapterModule>;
  postgres(): Promise<PostgresAdapterModule>;
}
```

A new scheme therefore needs changes in this repository:

- **`packages/stores/kit/src/adapter.ts`:** an `<Name>AdapterModule` type and its location type.
- **`apps/daemon/src/oss/types.ts`:** a new member of the `StoreUrl` union, and of
  `WorkspaceStorageFact.kind`.
- **`packages/contracts/src/daemon-api.ts`:** a new member of `WorkspaceStorageKind`.
- **`apps/daemon/src/oss/store-url.ts`:**
  - `parseStoreUrl` and the `ACCEPTED_FORMS` text
  - `StoreLoaders` and `DEFAULT_LOADERS`
  - the scheme switches in the registry: loader kind, location key, open and storage fact
- **`apps/daemon/src/oss/store-loaders.ts`:** a literal loader.
- **`package.json` and `apps/daemon/package.json`:** the new workspace package as a dependency.

## 7. Rules

- **No secret in errors, logs or labels.** Tokens, passwords, keys and signed URLs never appear in an
  error message, a log line, a storage label or a test snapshot. Read credentials only from
  `StoreOpenContext.env`. Show a Postgres URL only through `maskStoreUrl`.
- **Make a heavy SDK optional and load it lazily.** If your adapter depends on a large SDK, add the SDK
  to `OPTIONAL_PACKAGES` in
  [`apps/daemon/optional-packages.mjs`](../apps/daemon/optional-packages.mjs). Then load your adapter
  through `importOptional` from
  [`packages/platform/src/optional-module.ts`](../packages/platform/src/optional-module.ts), using a
  string-literal `import()`. A missing SDK then fails with a message naming the package to install,
  not a stack trace. The S3 and Postgres loaders already work this way:

```ts
// from apps/daemon/src/oss/store-loaders.ts
    s3: () => importOptional("@aws-sdk/client-s3", S3_STORE_FEATURE, () => import("@draftmesh/store-s3")),
    postgres: () => importOptional("pg", POSTGRES_STORE_FEATURE, () => import("@draftmesh/store-postgres")),
```

- **Never delete data on close.** `close()` releases resources and is idempotent.
- **Synthetic commit emails** use the non-routable domains already in use (`@draftmesh.internal`,
  `@draftmesh.device`, `@draftmesh.agent`, `@draftmesh.local`), or `example.com` in tests.
