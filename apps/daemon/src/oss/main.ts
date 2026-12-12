import "./quiet-sqlite-warning.js";
// ---------------------------------------------------------------------------
// The self-hosted server's process entry: `tsx apps/daemon/src/oss/main.ts [--config <path>]`,
// the same as `draftmesh start`.
//
// The warning filter is installed by the static import above; everything that reaches
// node:sqlite is loaded only afterwards, by the dynamic import below (a static import would be
// linked, and could warn, before the filter's body ran).
// ---------------------------------------------------------------------------

try {
  const { runStartCli } = await import("./start.js");
  process.exitCode = await runStartCli(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`[draftmesh] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
