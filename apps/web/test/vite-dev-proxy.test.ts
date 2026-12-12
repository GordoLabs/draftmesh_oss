// @vitest-environment node
// `pnpm dev:web` puts this Vite server in front of the OSS dev host. Every
// route the host's front serves itself must be proxied, or Vite's HTML
// fallback answers it with index.html and the SPA shows "We couldn't find
// that page." The browser-approval `draftmesh login` opens /cli/authorize and
// polls /cli/token on the public origin, so both must reach the host.
import { describe, expect, it } from "vitest";
import config from "../vite.config";

type ProxyTable = Record<string, unknown>;

async function proxyTable(): Promise<ProxyTable> {
  const factory = config as unknown as (env: { mode: string; command: string }) => { server?: { proxy?: ProxyTable } };
  const resolved = typeof factory === "function" ? factory({ mode: "development", command: "serve" }) : (config as unknown as { server?: { proxy?: ProxyTable } });
  return resolved.server?.proxy ?? {};
}

/** Vite matches a plain proxy key by `startsWith`. */
function proxied(table: ProxyTable, path: string): boolean {
  return Object.keys(table).some((key) => !key.startsWith("^") && path.startsWith(key));
}

describe("vite dev proxy", () => {
  it("sends the CLI browser-approval routes to the dev host", async () => {
    const table = await proxyTable();
    expect(proxied(table, "/cli/authorize")).toBe(true);
    expect(proxied(table, "/cli/token")).toBe(true);
  });

  it("does not swallow SPA paths that merely start with 'cli'", async () => {
    const table = await proxyTable();
    expect(proxied(table, "/client")).toBe(false);
    expect(proxied(table, "/clipboard")).toBe(false);
  });
});
