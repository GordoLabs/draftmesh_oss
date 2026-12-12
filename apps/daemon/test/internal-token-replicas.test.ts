// #1728: with more than one app replica behind the load balancer, discovery
// (which hands the browser the internal token) and the WebSocket upgrade
// (which checks it) can land on different replicas. A token minted per
// process refused about half of all upgrades with 401; every replica of one
// deploy must accept the same token.
import * as http from "node:http";
import * as net from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { attachUpgradeGate } from "../src/host/host.js";
import { mintToken, resolveInternalToken } from "../src/host/token.js";

const SECRET = "cookie-password-at-least-32-characters-long";

describe("resolveInternalToken", () => {
  it("gives every replica of one deploy the same token", () => {
    const a = resolveInternalToken({ secret: SECRET, deployId: "registry/draftmesh:abc123" });
    const b = resolveInternalToken({ secret: SECRET, deployId: "registry/draftmesh:abc123" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("changes with the deploy and with the secret, and never reveals the secret", () => {
    const base = resolveInternalToken({ secret: SECRET, deployId: "img:1" });
    expect(resolveInternalToken({ secret: SECRET, deployId: "img:2" })).not.toBe(base);
    expect(resolveInternalToken({ secret: SECRET + "x", deployId: "img:1" })).not.toBe(base);
    expect(base).not.toContain(SECRET);
  });

  it("falls back to a fresh random token without a deploy identity or a secret", () => {
    for (const opts of [
      { secret: SECRET, deployId: undefined },
      { secret: SECRET, deployId: "  " },
      { secret: "", deployId: "img:1" },
    ]) {
      const a = resolveInternalToken(opts);
      const b = resolveInternalToken(opts);
      expect(a).not.toBe(b);
      expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
  });
});

describe("upgrade gate across replicas (#1728)", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  });

  async function replica(token: string): Promise<number> {
    const server = http.createServer((_req, res) => res.end());
    attachUpgradeGate(server, {
      token,
      acceptedWsPaths: ["/v1/document-events"],
      onWsConnection: (socket) => socket.end(),
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return (server.address() as net.AddressInfo).port;
  }

  /** The status line a browser's upgrade, offering `token` as a subprotocol, gets back. */
  function upgradeStatus(port: number, token: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(
          [
            "GET /v1/document-events?workspaceId=w&path=a.md HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            `Sec-WebSocket-Protocol: bearer, ${token}`,
            "",
            "",
          ].join("\r\n"),
        );
      });
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("latin1");
        const match = /^HTTP\/1\.1 (\d{3})/.exec(buf);
        if (match) {
          socket.destroy();
          resolve(Number(match[1]));
        }
      });
      socket.on("error", reject);
    });
  }

  it("accepts on one replica the token discovery handed out on another", async () => {
    const deployId = "registry/draftmesh:abc123";
    const portA = await replica(resolveInternalToken({ secret: SECRET, deployId }));
    const portB = await replica(resolveInternalToken({ secret: SECRET, deployId }));
    const discovered = resolveInternalToken({ secret: SECRET, deployId });
    expect(await upgradeStatus(portA, discovered)).toBe(101);
    expect(await upgradeStatus(portB, discovered)).toBe(101);
  });

  it("refused the other replica's upgrade while each replica minted its own token", async () => {
    const tokenA = mintToken();
    await replica(tokenA);
    const portB = await replica(mintToken());
    expect(await upgradeStatus(portB, tokenA)).toBe(401);
  });
});
