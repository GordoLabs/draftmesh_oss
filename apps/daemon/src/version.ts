import * as fs from "node:fs";

// The daemon's version facts, kept in a module with no daemon behind it
// (#998). host.ts re-exports every name here, so nothing that already imports
// them from there changes; the light CLI entry (cli-main.ts) and the CLI verb
// modules import them from HERE so `draftmesh --version` never evaluates the
// HTTP host, its metrics, or anything it pulls in. It lives outside host/ so the package graph's
// cli-not-light rule (HOST_INPUT_PATTERN) holds for the CLI entry (p7 §5.3).

export const DAEMON_API_VERSION = "1";
/**
 * The package version this daemon was built from, injected whole by
 * apps/daemon/build.mjs (the same trick packages/mcp/build.mjs plays for the
 * shim's daemon pin). Declared rather than imported: it does not exist at
 * runtime in a dev run, which is why the read below goes through `typeof`.
 */
declare const __DRAFTMESH_VERSION__: string;
declare const __DRAFTMESH_BUILD_COMMIT__: string;

/** Dev runs (tsx, from source) have the workspace manifest instead of a define. */
function versionFromWorkspaceManifest(): string | null {
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
    );
    const version =
      manifest !== null && typeof manifest === "object"
        ? (manifest as { version?: unknown }).version
        : undefined;
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

/** What a daemon reports when neither source names a version — never a fake semver. */
export const DAEMON_VERSION_UNKNOWN = "unknown";

/**
 * Daemon build version, as `GET /v1/info`, OBS-003's health snapshot and the
 * MCP `serverInfo` all report it. One value rather than three literals in
 * three files: the doors disagreeing about what is running is precisely the
 * confusion diagnostics exist to remove — and the `0.0.0` a published 0.3.2
 * install used to answer (issue #286) told a bug reporter nothing at all.
 * (Test harnesses still override the host's `info.version`; only the default
 * lives here.)
 */
export const DAEMON_VERSION: string =
  typeof __DRAFTMESH_VERSION__ === "string" && __DRAFTMESH_VERSION__.length > 0
    ? __DRAFTMESH_VERSION__
    : (versionFromWorkspaceManifest() ?? DAEMON_VERSION_UNKNOWN);

/** The exact revision stamped into a packaged build; source runs omit it. */
export const DAEMON_BUILD_COMMIT: string | undefined =
  typeof __DRAFTMESH_BUILD_COMMIT__ === "string" && /^[0-9a-f]{40}$/i.test(__DRAFTMESH_BUILD_COMMIT__)
    ? __DRAFTMESH_BUILD_COMMIT__.toLowerCase()
    : undefined;
