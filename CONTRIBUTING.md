# Contributing to DraftMesh

Thanks for helping. This guide covers setup, running the server, tests, and pull requests. For
architecture and code conventions, read [AGENTS.md](AGENTS.md).

## 1. Setup

- **Node.js 24.11 or later** (the floor the published package declares).
- **pnpm 10.33.2**, the version pinned in `packageManager`. `corepack enable` is not available on
  Node 25 and later, so install it directly:

  ```sh
  npm i -g pnpm@10.33.2
  ```

- Install dependencies from the repository root:

  ```sh
  pnpm install
  ```

## 2. Run it

```sh
pnpm dev:web
```

This runs `scripts/dev-web.sh`. It starts the DraftMesh server (`apps/web/dev/dev-host.ts`, the same
server `draftmesh start` runs) on `127.0.0.1:5230` in a fresh temp folder with a temporary store,
the `none` sign-in provider and three demo documents, then starts the Vite dev server on
`127.0.0.1:5173` with hot reload. Open `http://127.0.0.1:5173/`. Nothing is kept after Ctrl-C. The
script header lists the `DM_DEV_*` variables (for example `DM_DEV_AUTH=builtin`).

To run the server alone from source, use `pnpm --filter @draftmesh/daemon start`.

## 3. Tests

```sh
pnpm test          # the default suite; needs no Docker
pnpm test:docker   # the storage-adapter and container suites; needs Docker
pnpm typecheck     # the type gate
```

While iterating, scope the run to the files you touched:

```sh
npx vitest run test/path/to/your.test.ts
```

`VITEST_MAX_WORKERS` caps vitest's worker count if your machine runs short of memory.

**Docker rule for new tests.** A test that starts a container, builds an image or otherwise needs a
container runtime goes in a file named `*.docker.test.ts`, and guards itself with
`dockerAvailable()` from `test/helpers/docker.ts`:

```ts
const docker = await dockerAvailable();
describe.skipIf(!docker)("…", () => { /* … */ });
```

The default suite must pass with Docker stopped; CI checks that. The pipelines are in `.woodpecker/`
and run on Woodpecker CI; [deploy/ci/README.md](deploy/ci/README.md) shows how to run them yourself.

## 4. Building the package

```sh
pnpm build:package
npm pack apps/daemon/dist --pack-destination /tmp/packs
node scripts/npm-package-smoke.mjs --tgz /tmp/packs/draftmesh-<version>.tgz --version <version> --channel latest
```

`<version>` is the `version` in `apps/daemon/package.json`, which a local build stamps unchanged: a
stable `X.Y.Z`, so the channel is `latest`. (`--channel dev` expects the `X.Y.Z-dev.N.g<sha7>`
version only CI writes.) Add `--commit <sha>` only when you built from a clean
tree at that commit: the build records the commit only then.

Maintainers publish; contributors never run `npm publish`.

A release is made by hand: the npm package with `scripts/release-npm.sh`, then the container image of the same
version with `scripts/release-image.sh`. To check the image a release would make, without publishing it, build
and test it from the tarball you packed. This needs a Docker that can run both x86-64 and ARM images:

```sh
scripts/release-image.sh --rehearse /tmp/packs/draftmesh-<version>.tgz
```

## 5. Pull requests

- Branch from `main`.
- Keep one topic per pull request.
- Put the tests for a change in the same pull request.
- CI must be green before merge.
- A `Signed-off-by` line is not required.
- By contributing, you license your contribution under the Apache License 2.0, as section 5 of the
  [LICENSE](LICENSE) describes.

## 6. Where to look

- [AGENTS.md](AGENTS.md): architecture and conventions.
- `docs/adapters.md`: storage adapters.
- `docs/agents.md`: agent policy.

## 7. Conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
