// Issue #286: a published 0.3.2 install answered `0.0.0` from `serverInfo`,
// `get_health` and `GET /v1/info` — "if I file a bug, which version do I
// quote?" The version now comes from ONE place (host.ts), which reads the
// build-time define in a published bundle and the workspace manifest in a dev
// run; every door reports that same value.

import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_VERSION, DAEMON_VERSION_UNKNOWN } from "../src/host/host.js";
import { MCP_SERVER_INFO } from "../src/mcp/route.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("the daemon knows its own version (#286)", () => {
  it("is the workspace manifest's version in a source run, never a placeholder", async () => {
    const manifest = JSON.parse(await fs.readFile(join(packageRoot, "package.json"), "utf8")) as {
      version: string;
    };
    expect(DAEMON_VERSION).toBe(manifest.version);
    expect(DAEMON_VERSION).not.toBe("0.0.0");
    expect(DAEMON_VERSION).not.toBe(DAEMON_VERSION_UNKNOWN);
    expect(DAEMON_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("is what the MCP door reports as serverInfo.version", () => {
    expect(MCP_SERVER_INFO).toEqual({ name: "draftmesh", version: DAEMON_VERSION });
  });
});
