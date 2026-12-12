// ---------------------------------------------------------------------------
// The `draftmesh` CLI entry (#998, #1407), built to dist/draftmesh-cli.mjs
// and imported by the published bin/draftmesh.js.
//
// DraftMesh is hosted-only (ADR-040): every command runs here, against a
// DraftMesh site, through cli/dispatch.ts. This entry never loads, starts or
// looks for a daemon.
// ---------------------------------------------------------------------------

import { runCliMain } from "./cli/dispatch.js";

runCliMain(process.argv.slice(2)).catch((err: unknown) => {
  console.error("[draftmesh] Fatal error:", (err as Error).message ?? err);
  process.exit(1);
});
