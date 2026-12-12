// `pnpm --filter @draftmesh/daemon start` runs the self-hosted server's own
// process entry, and that entry exists. It once named src/cloud-main.ts, the
// hosted entry, after that file was deleted.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};

describe("the daemon package's start script", () => {
  it("runs the OSS process entry under tsx", () => {
    expect(manifest.scripts.start).toBe("tsx src/oss/main.ts");
  });

  it("names a file that exists", () => {
    const target = manifest.scripts.start!.replace(/^tsx\s+/u, "");
    expect(existsSync(join(packageRoot, target)), target).toBe(true);
  });
});
