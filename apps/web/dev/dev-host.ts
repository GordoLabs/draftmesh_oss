// `pnpm dev:web`'s backend: the self-hosted DraftMesh server (startOss, the same composition
// `draftmesh start` runs) on 127.0.0.1:5230, behind the Vite dev server. vite.config.ts proxies /v1
// (and its WebSocket), /auth, /__draftmesh, /doc-frame, /mcp and /.well-known to it, so the browser
// talks to one origin (http://127.0.0.1:5173) and gets hot reload.
//
// The server runs in a fresh temp folder named "DraftMesh Demo" (so the one workspace is called
// that), on a temporary in-memory store, with sign-in provider `none`: you are the local owner, no
// sign-in. Three demo documents with a comment, a question and a suggestion are seeded (dev/seed.ts).
//
// Environment:
//   DM_DEV_HOST_PORT      the server's own port (default 5230)
//   DM_DEV_PUBLIC_ORIGIN  the origin the browser uses (default http://127.0.0.1:5173, Vite)
//   DM_DEV_AUTH           sign-in provider: none (default) or builtin (then open /auth/setup; no seed)
//   DM_DEV_STORE          the workspace's store URL (default temp:)
//   DM_DEV_DIR            run in this folder and keep it (default: a new temp folder, deleted on exit)
//   DM_DEV_SEED           0 to skip the demo documents

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startOss } from "@draftmesh/daemon/oss/start";
import { seedDemo, type SeedFetch } from "./seed.js";

const log = (line: string): void => console.log(`[dev-host] ${line}`);

async function main(): Promise<void> {
  const keptDir = process.env["DM_DEV_DIR"];
  let tempRoot: string | null = null;
  let cwd: string;
  if (keptDir !== undefined && keptDir !== "") {
    cwd = path.resolve(keptDir);
    await fs.mkdir(cwd, { recursive: true });
  } else {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dm-dev-"));
    cwd = path.join(tempRoot, "DraftMesh Demo");
    await fs.mkdir(cwd);
  }
  const removeTemp = async (): Promise<void> => {
    if (tempRoot !== null) await fs.rm(tempRoot, { recursive: true, force: true });
  };

  const provider = process.env["DM_DEV_AUTH"] ?? "none";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DRAFTMESH_PORT: process.env["DM_DEV_HOST_PORT"] ?? "5230",
    DRAFTMESH_BIND: "127.0.0.1",
    DRAFTMESH_PUBLIC_ORIGIN: process.env["DM_DEV_PUBLIC_ORIGIN"] ?? "http://127.0.0.1:5173",
    DRAFTMESH_AUTH_PROVIDER: provider,
    DRAFTMESH_STORE: process.env["DM_DEV_STORE"] ?? "temp:",
  };

  let host: Awaited<ReturnType<typeof startOss>>;
  try {
    host = await startOss({ cwd, env, log });
  } catch (err) {
    await removeTemp();
    throw err;
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await host.close();
    } finally {
      await removeTemp();
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (process.env["DM_DEV_SEED"] === "0") {
    log("seeding skipped (DM_DEV_SEED=0)");
  } else if (provider !== "none") {
    log(`seeding skipped: provider ${provider} has no owner until the first account is made at /auth/setup`);
  } else {
    const report = await seedDemo(`http://127.0.0.1:${host.port}`, host.internalToken, fetch as unknown as SeedFetch);
    for (const failure of report.failures) log(`seed: ${failure}`);
    if (report.workspaceId !== null) {
      log(`workspace "${path.basename(cwd)}" = ${report.workspaceId}`);
      log(`seeded ${report.documents.length} documents and ${report.markers} markers`);
    }
  }

  log(`ready: open ${host.publicOrigin}/`);
}

main().catch((err: unknown) => {
  console.error("[dev-host] fatal:", err);
  process.exit(1);
});
