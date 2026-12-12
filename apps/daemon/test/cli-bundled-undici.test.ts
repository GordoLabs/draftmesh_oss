// #1030: with HTTPS_PROXY set, every built `draftmesh` verb spun for the
// five-minute startup budget. The proxy-only route loads undici with a dynamic
// import, and esbuild's code splitting turns that into a chunk whose only
// export is `default` — so the named exports the code destructured were
// undefined in the bundle while every source test (tsx, Node's own CommonJS
// interop) saw them. This test therefore runs the BUNDLED hosted client,
// built with the build's own options, against a live server. (#1407: the
// loopback daemon transport and its probe went with the local CLI.)
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PACKAGE_EXTERNALS, NODE_BUNDLE_OPTIONS } from "../bundle-options.mjs";

const packageRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

type BundledHosted = typeof import("../src/cli/hosted-client.js");

let outdir: string;
let bundledHosted: BundledHosted;
const servers: http.Server[] = [];

async function listen(server: http.Server): Promise<number> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server address");
  return address.port;
}

beforeAll(async () => {
  // Inside the package, so the bundle resolves its externals as dist/ would.
  outdir = await fs.mkdtemp(path.join(packageRoot, ".bundled-undici-test-"));
  await esbuild.build({
    ...NODE_BUNDLE_OPTIONS,
    entryPoints: {
      "hosted-client": path.join(packageRoot, "src", "cli", "hosted-client.ts"),
    },
    external: PACKAGE_EXTERNALS,
    outdir,
    splitting: true,
    outExtension: { ".js": ".mjs" },
    absWorkingDir: packageRoot,
    logLevel: "silent",
  });
  bundledHosted = (await import(pathToFileURL(path.join(outdir, "hosted-client.mjs")).href)) as BundledHosted;
}, 60_000);

afterAll(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    })
  );
  await fs.rm(outdir, { recursive: true, force: true });
});

describe("the bundled CLI with HTTPS_PROXY set (#1030)", () => {
  it("reaches the hosted origin through the configured proxy with the bundled undici", async () => {
    const origin = await listen(
      http.createServer((_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end('{"hosted":true}');
      })
    );
    // A tunnelling proxy that sends every CONNECT to the stub origin, so the
    // origin's hostname needs no DNS and cannot be bypassed as loopback.
    let tunnels = 0;
    const proxy = http.createServer((_request, response) => response.writeHead(405).end());
    proxy.on("connect", (_request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
      tunnels += 1;
      const upstream = net.connect(origin, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    const proxyPort = await listen(proxy);
    const hosted = bundledHosted.hostedFetch(`http://hosted.invalid:${origin}`, {
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    });
    try {
      const response = await hosted.fetch(new URL(`http://hosted.invalid:${origin}/v1/identity`));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hosted: true });
      expect(tunnels).toBe(1);
    } finally {
      await hosted.close();
    }
  }, 20_000);
});
