# AGENTS.md

Guidance for contributors, and for the coding agents they work with, on this repository. Human
setup, pull-request steps and community rules are in [CONTRIBUTING.md](CONTRIBUTING.md); security
reports follow [SECURITY.md](SECURITY.md); user documentation starts at [docs/README.md](docs/README.md).

## 1. What this repo is

DraftMesh is a self-hosted server for reading, annotating and collaborating on Markdown documents,
by people and by AI agents. This pnpm monorepo holds the server, the `draftmesh` CLI, the web app,
the storage adapters and the MCP door agents connect through. Everything is TypeScript (ESM) and
runs from source; the published npm package is one esbuild bundle of the CLI plus the built web app.

| Path | What it holds |
|---|---|
| `apps/daemon` | The `draftmesh` CLI, the server it starts (`apps/daemon/src/oss/`), the HTTP routes, and the package build (`apps/daemon/build.mjs`). |
| `apps/server` | Library code the host consumes: auth providers, doc access, the version-backed doc store. Not a second deployable. |
| `apps/web` | The web app (Vite + React SPA). A separate TypeScript island with its own tsconfig. |
| `apps/desktop` | The GordoLabs Deployer: an Electron app that walks a user through setting up a server, by driving `deploy/terraform`. The same code also runs as a server for administrators. Its developer guide is `apps/desktop/README.md`. |
| `packages/contracts` | Wire shapes shared by every surface: markers, error codes, paths. |
| `packages/engine` | The surface-agnostic document core: doc stores, markers, policy, export, the versioning interface. No HTTP, no auth. |
| `packages/mcp` | The MCP tool surface (and the CLI's tool verbs). |
| `packages/platform` | Process-level pieces: the SQLite MetaStore, optional-module loading, observability. |
| `packages/stores/*` | Storage adapters behind one `VersionBackend` interface: `fs`, `s3`, `github`, `postgres`, `memory`, plus the shared `kit`. |
| `skills/` | The DraftMesh agent skill shipped to users. |
| `examples/` | Standalone sample projects, outside the pnpm workspace (their tests run with `node --test`). |
| `scripts/` | The dev launcher, the package smoke, release planning, the secret scan, and the CI steps (`scripts/ci/`). |
| `.woodpecker/` | The CI pipelines (Woodpecker CI). |
| `deploy/` | Terraform for self-hosting, per-environment settings, and a CI server with opt-in deploy pipelines. |
| `test/` | Root integration tests and shared helpers (`test/helpers/`). |
| `docs/` | User documentation. |

Workspace packages are listed in `pnpm-workspace.yaml`: `packages/*`, `packages/stores/*`, `apps/*`.
Ignore `dist/` and other build output; it is not source.

## 2. Commands

Run every command from the repository root.

```sh
pnpm install                            # install dependencies
pnpm dev:web                            # the server + Vite with hot reload; open http://127.0.0.1:5173/
pnpm --filter @draftmesh/daemon start   # the server alone, from source
pnpm test                               # the default Vitest suite (needs no Docker)
pnpm test:docker                        # only the *.docker.test.ts files (needs Docker)
pnpm typecheck                          # the type gate: root tsc, then tsc -p apps/web, then tsc -p apps/desktop
pnpm build:package                      # build the web app, then the npm package bundle
pnpm --filter @draftmesh/web e2e        # Playwright editor specs (outside Vitest)
pnpm --filter @draftmesh/desktop start  # the desktop app, from source (downloads Electron once)
pnpm --filter @draftmesh/desktop package # its installers for this platform, into apps/desktop/release
```

There is no lint script; `pnpm typecheck` is the gate. It is three passes because `apps/web` and
`apps/desktop` are excluded from the root `tsconfig.json` and have their own.

`pnpm dev:web` runs `scripts/dev-web.sh`. It starts `apps/web/dev/dev-host.ts` (the same server
`draftmesh start` runs) on `127.0.0.1:5230` in a fresh temp folder on a temporary store, with the
`none` sign-in provider and three demo documents, then starts Vite on `127.0.0.1:5173`, which
proxies the API to it. Open `127.0.0.1`, not `localhost`: the dev host's origin, redirects and
cookies name `127.0.0.1:5173`. The script header lists its `DM_DEV_*` variables.

The package smoke checks a packed tarball the way a new user installs it. Build and pack into a
temp directory first, then run it with the options its header documents:

```sh
node scripts/npm-package-smoke.mjs --version <version> --channel latest --tgz <file.tgz>
```

A local build keeps the stable `version` from `apps/daemon/package.json`, so pass that and
`--channel latest`: `--channel dev` wants the `X.Y.Z-dev.N.g<sha7>` version only CI writes
(`scripts/ci/package.sh`). Pass `--commit <sha>` only for a build from a clean tree at that commit.

**Never publish anything**: no `npm publish`, `npm dist-tag`, `docker push`, or release dispatch.

## 3. Scoped tests

The machine you run on is shared and finite. Vitest forks a process per test file, and most of
`apps/web/test` runs under jsdom at a few hundred MB per worker.

- **Run the files you touched, by name**, plus the files that directly import what you changed:
  `npx vitest run <path/a.test.ts> <path/b.test.ts>`, or one case with `-t '<case name>'`.
- Run a directory or the full suite once, capture its output to a file, and re-run only the files
  that failed. Never loop a wide run to find a failure.
- **Always run Vitest from the repository root.** Running it after `cd apps/web` uses that
  package's own Vite config, which skips the root `setupFiles` (`test/vitest.setup.ts`); whole files
  then fail in ways that look like real regressions.
- `vitest.config.ts` caps a run at 4 workers. `VITEST_MAX_WORKERS` overrides the cap when a run has
  the machine to itself.

**The default suite is Docker-free.** A test that starts a container, builds an image or needs a
container runtime lives in a file named `*.docker.test.ts` and guards itself with
`dockerAvailable()` from `test/helpers/docker.ts`:

```ts
import { dockerAvailable } from "../helpers/docker.js";
const docker = await dockerAvailable();
describe.skipIf(!docker)("…", () => { /* … */ });
```

`pnpm test` still collects those files; without Docker they skip. `pnpm test:docker` runs only
them. `test/hygiene/docker-tests-marked.test.ts` fails when a container-booting test is unmarked.

- **Postgres:** `test/helpers/pg.ts` starts a Postgres container, or uses `DM_TEST_PG_URL` (a
  `postgres://` URL to an existing server) when it is set.
- **Container image:** `test/container/container.docker.test.ts` is doubly gated. It runs only when
  `DM_TEST_CONTAINER_IMAGE=<tag>` names a built image, or `DM_TEST_CONTAINER_BUILD=1` asks it to
  build one.

Playwright specs live outside Vitest (excluded in `vitest.config.ts`; they throw if Vitest loads
them) and run through `pnpm --filter @draftmesh/web e2e`.

### Network stubs in `apps/web` tests: `mswFetch`

Web tests stub the network with `mswFetch(...handlers)` from `apps/web/test/msw-fetch.ts`. It
returns a `vi.fn<typeof fetch>` to inject as `fetchFn` and resolves MSW handlers
(`import { http, HttpResponse } from "msw"`) by **exact path**. A route under another route's path
(`…/docs/{path}/agents` under the document) is a different path, so the parent's handler never
answers it. Never declare a trailing `docs/*` wildcard.

- Write paths as `*/v1/...`, encoded exactly as the request carries them (`my%20notes.md`).
- MSW ignores the query string. Branch on the query inside the resolver and return `undefined` to
  fall through to the next handler on the same path.
- Handlers are first-match: put a test's overrides before its base handlers.
- An unmatched request rejects with `TypeError("mswFetch: no handler for …")`, so a missing stub
  surfaces as a failure.
- A route the shell fires on mount gets one `DEFAULT_HANDLERS` row in `apps/web/test/msw-fetch.ts`
  and a case in `apps/web/test/msw-fetch.test.ts`, in the same change.
- Don't assert `toHaveBeenCalledTimes(n)` on a blanket fetch spy: any new request inflates it.
  Filter the spy by the route under test.

## 4. Module conventions

- **ESM everywhere.** Every package is `"type": "module"`. The root packages resolve as `NodeNext`;
  `apps/web` and `apps/desktop` use `Bundler` resolution.
- **Relative imports carry the `.js` suffix** in root packages (`"../http.js"`). Cross-package
  subpath imports do not (`@draftmesh/engine/version/backend`). `apps/web` and `apps/desktop` imports carry no
  suffix.
- **Packages export TypeScript source**: `"./*": "./src/*.ts"`. Import through subpaths, never a
  package root: `packages/engine/src/index.ts` is a deliberate stub and `@draftmesh/platform`
  exposes only `./*`.
- `strict` and `noUncheckedIndexedAccess` are on repo-wide.
- **Optional packages** (`pg`, `@aws-sdk/client-s3`, `@workos-inc/node`, `pdfkit`, listed in
  `apps/daemon/optional-packages.mjs`) load only through `importOptional` from
  `packages/platform/src/optional-module.ts`, with a string-literal `import()` in the thunk:
  `importOptional("pg", "the Postgres store", () => import("@draftmesh/store-postgres"))`. A missing
  package becomes `OptionalModuleMissingError`, whose message names the package to install.
- **Never rely on listing order.** The in-memory backend sorts paths by UTF-16 code unit, Postgres
  by collation. Sort explicitly where order matters, and never pin an order in a test.
- **No secrets in errors, logs or snapshots.** Never print a token, password, API key or setup-link
  token. Tests assert on shape (`/^dm_agt_[A-Za-z0-9_-]+$/`), not value.
- **Contact address.** The only DraftMesh address is the support address published in
  [SECURITY.md](SECURITY.md). It may appear only on human-contact surfaces (the list is
  `HUMAN_CONTACT_FILES` in `scripts/secret-scan.mjs`); don't add it elsewhere, and don't invent
  another address. Examples use `docs.example.com` and `example.com`. The tests under
  `test/hygiene/` enforce this.
- **Errors are a shared contract.** `packages/contracts/src/errors.ts` and
  `packages/contracts/src/error-policy.ts` map each error code to its status, message and
  retryability. Add codes there, not as ad-hoc strings.

Tests live in `test/` (root, integration-heavy) and in each package's own `test/` directory.

## 5. Architecture

**Entry.** `apps/daemon/src/cli-main.ts` is the `draftmesh` CLI. `draftmesh start` reaches
`apps/daemon/src/oss/start.ts`, which loads the config (`apps/daemon/src/oss/config.ts`: the file
`draftmesh.config.yml` plus `DRAFTMESH_*` overrides such as `DRAFTMESH_PORT`; default port 4400)
and calls `composeOssHost` in `apps/daemon/src/oss/compose-oss-host.ts`. That builds the OSS
services and hands them to the one shared composition, `composeHost` in
`apps/daemon/src/host/compose-host.ts`.

**Request path.**

1. **The front** (`apps/daemon/src/oss/front-listener.ts`) is the single ingress and the trust
   boundary. It strips every client-sent identity header, applies the Host allowlist and the
   strict Origin rule (`apps/daemon/src/oss/request-gates.ts`), authenticates the caller, and
   stamps the trusted principal headers. It serves `/auth/*`, `/v1/auth/me`, `/v1/instance/*`,
   `/.well-known/*` and the CLI browser login itself. `/mcp` requires a bearer: a `dm_agt_` /
   `dm_pat_` token verified against the MetaStore (`apps/daemon/src/oss/bearer-auth.ts`) or, when
   enabled, an OAuth access token (`apps/daemon/src/oss/mcp-oauth.ts`).
2. **The inner host** (`apps/daemon/src/host/host.ts`) serves `/v1` and the web app. It assumes
   the front's gates already ran: never mount a route around the front.
3. **Doc access and policy.** `createOssDocAccess` in `apps/server/src/docs/doc-access.ts`
   resolves every document request: the caller, read fresh from the MetaStore each time; the
   workspace; its store; then the workspace's own `draftmesh.policy.yml`, evaluated by
   `packages/engine/src/policy/evaluate.ts` (format in `packages/engine/src/policy/policy-file.ts`).
   A per-caller decorator (`apps/server/src/docs/policy-doc-store.ts`) applies the decision to each
   store call. It fails closed: an unknown op or context shape refuses.
4. **Stores.** Each workspace has a store URL (`temp:`, `file:`, `s3://`, `github:`,
   `postgres://`). `apps/daemon/src/oss/store-url.ts` parses it and opens a `VersionBackend`
   (`packages/engine/src/version/backend.ts`) through the adapter loaders in
   `apps/daemon/src/oss/store-loaders.ts`. `apps/server/src/docs/backend-doc-store.ts` is the doc
   store over any backend. Its write gate is per document: a stale base passes when that
   document's bytes are unchanged at the head.

**MetaStore.** Instance metadata (members, sessions, agents, tokens, invites, activity) lives in
SQLite through `node:sqlite`: `packages/platform/src/meta/sqlite-meta-store.ts`, opened by
`packages/platform/src/meta/open-meta-store.ts`. The default is `sqlite:./.draftmesh/meta.db`
beside the config; `DRAFTMESH_META_URL` overrides it. The memory MetaStore is the same code on
`:memory:`.

**Auth providers.** The interface is `apps/server/src/auth/provider.ts`; the providers are in
`apps/server/src/auth/providers/`: `none` (loopback only; you are the local owner), `builtin`
(email and password; the first start prints a one-time setup link), `oidc`, and `workos` (needs
the optional `@workos-inc/node`). With no provider configured, a loopback bind gets `none` and any
other bind gets `builtin`; the config refuses `none` on a non-loopback bind.

**Web app.** `apps/web` builds to `apps/web/dist`. `apps/daemon/src/oss/web-dist.ts` picks the
directory to serve: `server.webDist` from the config, else `web/` beside the packaged bundle, else
`apps/web/dist` in a source checkout. `apps/daemon/src/host/static.ts` serves it.

**MCP.** Tools are defined in `packages/mcp/src/server.ts` and `packages/mcp/src/registry.ts`. The
host mounts them at `/mcp` through `apps/daemon/src/oss/mcp-door.ts`, which builds a fresh surface
over the same doc access per request, so one policy decides both MCP and `/v1`.

**Markers are HTML comments in the file.** The envelope is `<!-- @draftmesh{…} -->`, parsed and
serialized in `packages/contracts/src/markers/`. Markers must degrade gracefully in any other
editor; nothing may assume a sidecar store. After a marker operation the web client adopts the
host's canonical content rather than splicing locally.

**Adding a store?** Run the behavioural contracts: `packages/engine/src/docs/doc-store-contract.ts`
for doc stores (split into read and write halves) and `test/helpers/version-backend-contract.ts`
for backends. Tests that need a backend take one from `test/helpers/version-store-fixture.ts`.

**The web editor has one model at a time.** `DocMode` is `"view" | "suggest" | "edit" | "code"`.
For Markdown, `view` / `suggest` / `edit` are modes of one mounted ProseMirror view
(`apps/web/src/editor/pm/`), and ProseMirror is the document while mounted: read it through
`handle.serialize()` (or `docText()` in `apps/web/src/ui/document-view.tsx`) when you need it.
CodeMirror 6 is the model only in `code` mode and for non-Markdown documents. Never keep a
parallel string.

## 6. Known gotchas

Each of these has caused a real bug at least once. Read the group for what you are touching.

### Packaging and startup

- **The SQLite warning filter loads first.** `node:sqlite` prints an ExperimentalWarning when it is
  linked, and ESM links static imports before any module body runs. So
  `apps/daemon/src/oss/quiet-sqlite-warning.ts` is the first import of each entry
  (`apps/daemon/src/oss/main.ts`, `apps/daemon/src/oss/start.ts`,
  `apps/daemon/src/oss/agent-cli.ts`), and the CLI dispatcher reaches modules that touch
  `node:sqlite` only by dynamic import. In the package, `sqliteWarningFilter()` in
  `apps/daemon/publish-manifest.mjs` puts the same filter in the bin itself, because the bundle
  hoists the external `node:sqlite` import above every inlined module.
- **esbuild hoists external imports.** In the package bundle every optional package is external,
  and a static import of one lands at the top of the chunk that contains it. If that chunk is in
  the CLI's static closure, `draftmesh --version` fails without the optional package installed.
  Load optional packages only through `importOptional`. `checkPackageGraph` in
  `apps/daemon/bundle-graph.mjs` enforces this, and `apps/daemon/build.mjs` fails on a violation.
- **`workspaces` in the config is a mapping, not a list**: workspace name to `{ store }`. A YAML
  list is refused with a ConfigError.
- **`.draftmesh/` under a folder store holds server state**: the version history
  (`.draftmesh/versions`, `packages/stores/fs/src/fs-layer.ts`), slots for workspaces created at
  run time (`.draftmesh/workspaces/<id>`), and by default the MetaStore database. The scanner skips
  it. Never treat it as documents, and never delete it to clean up.
- The PDF renderer resolves its fonts as `new URL("./fonts/", import.meta.url)`, so
  `packages/engine/src/export/fonts/` must sit beside the renderer in source and beside the chunk
  in the package (`apps/daemon/build.mjs` copies it). A missing directory throws on export by
  design. Never fall back to pdfkit's standard-14 fonts, which draw non-Latin text as wrong glyphs.

### Host and MCP

- The MCP surface is rebuilt per HTTP request (the transport is stateless). Any stateful hook (a
  queue, a dedupe set, a concurrency bound) must live on the host's dependencies, never inside the
  surface.
- Never add a read path that calls `backend.snapshot(ref)` unfiltered; use `readDocTipSnapshot` or
  `readFileAt` (`apps/server/src/docs/backend-doc-store.ts`). An unfiltered snapshot once took a
  server down when a workspace's assets grew large.
- Every responder serializing a `DocError` goes through `docErrorBody()` in
  `apps/daemon/src/http.ts`.
- `window.draftmesh.readJson(path)` (the HTML page data bridge,
  `packages/contracts/src/doc-frame.ts`) takes workspace-root paths, not document-relative ones.

### Markers, offsets and rendering

- Offset code (e.g. `packages/engine/src/docs/question-detect.ts`) uses **JS-string** indices even
  where a name sounds byte-oriented (`spliceByteOffset`). Never substitute `TextEncoder` offsets.
- Never put the `u` flag on a masking regex over document text: it matches by code point, so a
  surrogate pair collapses from 2 UTF-16 units to 1 and every later offset shifts.
- Never strip `<!-- ... -->` marker comments with a naive regex. Use
  `packages/engine/src/docs/strip-markers.ts`, which intersects marker spans with the real mdast
  HTML-node ranges.
- github-slugger's `""` is a valid slug (an image-only heading produces it). Never mint a heading
  slug directly with `slugForHeadingAtOffset`; round-trip through `resolveSectionAnchor`.
- Never approximate the Markdown parser for projection or offset work. Use
  `mdast-util-from-markdown` with `gfm()`, so the source-side and DOM-side walks count against the
  same projection.
- Marker comments are stripped from the editable DOM and rendered as an overlay, so marker bytes
  cannot be recovered from a chip's DOM node. Serializers use the raw source slice.
- Workspace map extraction (`packages/engine/src/docs/workspace-map.ts`): bump
  `MAP_EXTRACTION_VERSION`, never `STORED_WORKSPACE_MAP_VERSION`, when `extractDocFacts` changes.
- The approval reviewer key (`packages/contracts/src/reviewer-key.ts`) is the one place identity
  for superseding approvals is computed. Approval markers pin a markers-stripped content hash, so
  code that removes a marker must mirror the hasher's strip rule.

### Web editor (ProseMirror and CodeMirror 6)

- Never stamp a class, tabindex or focus onto an inner contenteditable node: ProseMirror's DOM
  observer reverts it within a tick. Use a node decoration. Never `focus(pos + 1)` into a leaf
  atom; use `setNodeSelection`.
- Nothing serializes the ProseMirror document per keystroke; a keystroke only flags `isEdited()`.
  Treat a `null` from `handle.serialize()` as a failure, never as an empty document.
- `apps/web/src/ui/document-view.tsx` unmounts its loaded subtree on any workspace or path change,
  so child panels always remount.
- A cross-pane request ("reveal this folder") lives as shell state that only the shell retires:
  use a monotonic nonce plus child-reported consumption, never a child's `useRef` flag.
- Any store wired through a React effect's setup and cleanup must be restartable after `stop()`:
  StrictMode mounts twice in development. Use a generation counter, not a one-way latch.
- Never pass a live `EditorView` across a React prop boundary. React's dev render logger walks
  props three levels deep, reaches the HTML frame's opaque-origin window and throws
  `SecurityError`. Pass a `CmViewAccess` accessor (`apps/web/src/editor/cm-view-access.ts`).

### Desktop app

- `apps/desktop/src/shared/contract.ts` is the only contract between the window and the main process.
  The window never receives a secret back, never names a file path and never sends a command; the main
  process validates every argument.
- Each deployment keeps a frozen copy of the `deploy/terraform` tree beside its Terraform state, so a
  newer app cannot change a server by surprise. Only an upgrade replaces the copy.
- A change under `deploy/terraform` therefore reaches people twice: in the repository, and in the next
  build of the app. Keep the variables and outputs the app uses, or change both together.
- New servers build the newest commit on the repository and branch the user chose (the public `main` by
  default). The bundle carries a commit to fall back on, so it must be pushed before anyone packages the app.
- The same code runs as a server for administrators (`apps/desktop/src/web/`, the Dockerfile's `deployer` stage).
  Every call is checked there: keep new ones behind `apps/desktop/src/main/ipc.ts`.
- Don't add `electron` to pnpm's approved build scripts: the container image installs this whole
  workspace, on small servers too. The start script fetches the binary when it is missing.
- What is particular to a product is in its settings file (`apps/desktop/src/products/`; format in `docs/deployer-products.md`),
  not in the code. Other people write those files: `parseProduct` checks every value before it reaches a script or a page.
- No text in the app may ask the user to run a command or install a tool.

### UI and sanitization

- Never widen `className` in a hast sanitize schema to allow-all: it lets an author inject a
  full-viewport overlay with ordinary utility classes. `strip` drops an element; omission only
  unwraps it.
- An inline SVG that colours through a CSS variable must set `style="stroke:var(--x)"`, never a
  presentation attribute, which is inert in real browsers (jsdom can't tell the difference).
- The in-app Help pages (`apps/web/src/help/content/`) make claims users rely on. When a change
  adds or removes a capability a Help page describes, edit that page in the same change.

## 7. Contributing

- Setup, running the server, tests and pull requests: [CONTRIBUTING.md](CONTRIBUTING.md).
- Reporting a vulnerability: [SECURITY.md](SECURITY.md).
- User documentation: [docs/README.md](docs/README.md).

Before opening a pull request, run `pnpm typecheck` and the test files covering your change, and
say in the description which ones you ran.
