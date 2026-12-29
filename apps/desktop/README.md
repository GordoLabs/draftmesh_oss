# GordoLabs Deployer

An Electron app that sets up a server with DraftMesh, or another product, for somebody who does not use a command line. It drives
the Terraform in [`deploy/terraform`](../../deploy/terraform/README.md). What it does for its user is in
[docs/deployment.md](../../docs/deployment.md#deploy-with-the-desktop-app); this page is for working on it.

The same code also runs as a server that administrators open in a browser:
[docs/deployment.md](../../docs/deployment.md#deploy-the-deployer-as-a-server).

## Layout

| Path | What it holds |
|---|---|
| `src/shared/contract.ts` | The one contract between the window and the main process. |
| `src/products/` | What the app knows about each product, from a settings file: DraftMesh and the Deployer here, others from their repositories ([the format](../../docs/deployer-products.md)). `catalog.json` lists the ones it offers from the start. |
| `src/shared/internal.ts` | The interfaces between the main-process modules. |
| `src/main/` | The Electron main process, the preload script and the deployment manager. |
| `src/engine/` | The deployment folders and the Terraform runner. |
| `src/targets/` | One adapter for each place to deploy to. |
| `src/dns/` | One client for each DNS provider, and the rules for changing somebody's address record. |
| `src/signin/` | What the app sets up at a sign-in provider: the addresses WorkOS needs. |
| `src/ssh/` | SSH, the checks on an existing server, and the steps after an apply. |
| `src/renderer/` | The window (React), the same for both editions. `static/index.html` is its page in the app, `static/server.html` on a server. |
| `src/web/` | The server edition: sign-in, administrators, HTTP and its settings. `src/shared/server-contract.ts` is what it adds to the contract. |
| `locks/` | The Terraform provider lock files shipped with the app, `<target>.terraform.lock.hcl`. |
| `build.mjs`, `scripts/` | Bundling, starting and packaging. |
| `electron-builder.yml`, `build-resources/` | The installers and their icons. |

Rules that hold everywhere:

- The window never gets a secret back, never names a file path and never sends a command.
- No text in the app asks the user to run a command or install a tool.
- A deployment's folder holds a frozen copy of the templates. Only an upgrade replaces it.
- What differs between the editions is asked of `edition`. `src/shared/wording.ts` rewrites messages that speak of "this computer" for the server.
- The server edition checks every call on the server: who asks, from where, and the arguments (the checks in `src/main/ipc.ts`).
- A dialog with a form goes outside `Page`, which is a form. Browsers drop the submit of a nested one; jsdom does not.
- Tests use fakes and temporary folders: no network, no Docker, no Terraform, no cloud account.

- A name, path or setting of one product belongs in its settings file, not in the code. A page asks `view.about`, the main process `productOf(record)`.
- A deployment keeps the settings file of the release it runs. It changes with an update only.
- With no `product` variable, `deploy/terraform` must render the same script as before, to the byte: another one replaces running servers.

## Run and test

From the repository root:

```sh
pnpm --filter @draftmesh/desktop start
npx vitest run apps/desktop/test
npx tsc -p apps/desktop/tsconfig.json
```

Unit tests don't load Electron, so they miss an app that does not start. After a change to `build.mjs`, `src/main/main.ts`
or the preload script, run `node apps/desktop/build.mjs && node apps/desktop/scripts/check.mjs`. It starts the real app beside
your own and waits for its first page. `package` does the same with the app it built, and fails if it does not start.

`start` downloads the Electron binary the first time. `pnpm install` does not, and `electron` must stay out of
pnpm's approved build scripts, because the container image installs this whole workspace on small servers.

The app was called DraftMesh Deployer first. Its data folder and its entry in the operating system's keychain keep that name
(`STORED_NAME` in `src/main/main.ts`, `productName` in `package.json`): with another one, people lose sight of their servers.

The app keeps its deployments in Electron's `userData` folder. To work beside a real installation, set
`DRAFTMESH_DEPLOYER_USER_DATA` to the absolute path of another folder.

### The server edition

```sh
node apps/desktop/build.mjs --server
DRAFTMESH_DEPLOYER_DATA=/tmp/deployer node apps/desktop/dist-server/server.cjs
```

It listens on `http://127.0.0.1:4400` and prints the link that creates the owner account. The image is the `deployer`
stage of the root `Dockerfile`. Keep the line `FROM … AS deployer` as it is: the app looks for it in a repository before it
offers to deploy the Deployer from there.

### The commit new servers run

New servers build DraftMesh from the newest commit on the chosen repository and branch (`src/engine/source.ts`), the public `main` by default.
The bundle carries a commit of the public repository for when that has never been read: the newest
commit your branch shares with `origin/main`, or `DRAFTMESH_RELEASE_COMMIT` (40 hex characters). The commit must
be pushed to the public repository, or a server that uses it fails to build. The build prints the one it used.

## Package

```sh
pnpm --filter @draftmesh/desktop package          # installers, into apps/desktop/release
pnpm --filter @draftmesh/desktop package --dir    # only the unpacked app, which is faster
```

This builds for the platform it runs on: a dmg and a zip for each Mac processor, a per-user installer on
Windows, an AppImage and a deb on Linux. It never publishes. Package from a clean checkout: everything under
`deploy/terraform` goes into the installer, except settings, state and provider downloads.

The icons are GordoLabs' own, and so is the artwork in `src/shared/brand.ts`: black and orange on light surfaces, white and a
lighter orange on dark ones. `icon.png` and `icon-mac.png` are made from `icon.svg`; `icon-mac.png` has the margin macOS icons need.
White text on the orange is too faint to read, so text on it is black.

## Signing

Nothing is signed with a certificate by default, and the script does not go looking for one in your keychain. On a Mac the app gets an
ad-hoc signature, which Apple silicon needs to start it at all. Gatekeeper and SmartScreen warn about
unsigned installers that were downloaded, so don't hand those to users. To sign, set these for `package`:

| Platform | Certificate | Environment variables |
|---|---|---|
| macOS | Developer ID Application (Apple Developer Program) | `CSC_LINK` (the `.p12` file) and `CSC_KEY_PASSWORD`, or `CSC_NAME` for one in the keychain |
| macOS, notarization | An App Store Connect API key, or an Apple ID | `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`; or `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` |
| Windows | An Authenticode code-signing certificate | `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` |

Keep them in a secret store, never in this repository. A Windows certificate held in a hardware token or a
cloud service needs electron-builder's own settings for it.

## Bump Terraform and the providers

The app downloads one pinned Terraform version and checks it against pinned checksums; both are in
`src/engine/terraform.ts`. Take new checksums from HashiCorp's signed `SHA256SUMS` file for that version.

`locks/` pins the provider versions and their checksums for every platform the app runs on. After a change to a
`versions.tf` under `deploy/terraform`, or to move to newer providers, copy that configuration and `modules/`
to a scratch folder, keeping their places beside each other, run this in the configuration's folder, and copy the
`.terraform.lock.hcl` it writes over that target's file in `locks/`:

```sh
terraform providers lock -platform=darwin_arm64 -platform=darwin_amd64 -platform=windows_amd64 -platform=linux_amd64
```

Deployments that exist keep the templates they were created with until their owner upgrades them.
