import "@draftmesh/daemon/oss/quiet-sqlite-warning";
// The program of a Deployer server.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildManager } from "../main/build-manager";
import type { AppInfo } from "../shared/contract";
import { APP_VERSION } from "../shared/release";
import { ConfigProblem, readConfig } from "./config";
import { serve } from "./serve";

/** Beside this file in the image; in a checkout, where they are kept. */
const beside = (packaged: string, source: string): string => {
  const path = join(__dirname, packaged);
  return existsSync(path) ? path : join(__dirname, source);
};
const log = (line: string): void => void process.stdout.write(`${line}\n`);

async function run(): Promise<void> {
  const running = await serve(readConfig(process.env, process.cwd()), {
    log,
    assetsDir: join(__dirname, "web"),
    buildManager: (parts) => buildManager({
      ...parts,
      templatesDir: beside("terraform", "../../../deploy/terraform"),
      locksDir: beside("locks", "../locks"),
      fetchFn: fetch,
      version: APP_VERSION,
      platform: process.platform as AppInfo["platform"],
    }),
  });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void running.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

run().catch((error: unknown) => {
  // Anything else than a setting comes with where it happened.
  process.stderr.write(`${error instanceof ConfigProblem ? error.message : error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(error instanceof ConfigProblem ? 2 : 1);
});
