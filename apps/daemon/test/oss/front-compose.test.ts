// The OSS front wrapped around a real composeHost (stub service seams, no Postgres), provider none:
// discovery hands a same-origin page the internal token, and that token — and only it — makes
// the front stamp the local owner onto /v1 requests that host.ts and http.ts then serve.
//
// createNoneAuthProvider (auth-core, wave 2) is not in this checkout, so the provider here is an
// in-file none-shaped AuthProvider; the MetaStore is an in-file fake (the front only reads it for
// dm_ tokens, which these cases do not send).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import type { NoneAuthProvider } from "@draftmesh/server/auth/provider";
import { newMemberId } from "@draftmesh/server/oss/identity";
import { composeHost, type HostHandle } from "../../src/host/compose-host.js";
import { composeHostStubOptions, hostRequest } from "../compose-host-fixture.js";
import { createOssFront } from "../../src/oss/front-listener.js";
import type { OssFront } from "../../src/oss/types.js";

const INSTALL_ID = "01JINSTALL000000000000000B";

const owner: MemberRecord = {
  id: newMemberId(), email: null, displayName: "Local owner", role: "owner", passwordHash: null,
  externalSubject: null, createdAt: 0, disabledAt: null,
};

function noneProvider(): NoneAuthProvider {
  return {
    kind: "none",
    browserSessions: false,
    start: async () => {},
    authenticate: async () => null,
    ownsRoute: () => false,
    handleRoute: async () => { throw new Error("none owns no routes"); },
    signInRedirect: async () => null,
    me: async () => null,
    close: async () => {},
    owner: async () => owner,
  };
}

const meta = {
  kind: "sqlite",
  durable: false,
  members: { get: async () => null },
  agents: { get: async () => null },
  tokens: { getByHash: async () => null, touch: async () => {} },
} as unknown as MetaStore;

describe("OSS front around composeHost (provider none)", () => {
  let handle: HostHandle;
  let port = 0;

  beforeAll(async () => {
    const provider = noneProvider();
    let front: OssFront | undefined;
    const opts = await composeHostStubOptions({});
    handle = await composeHost({
      ...opts,
      wrapListener: (inner) => {
        front = createOssFront({
          inner,
          internalToken: opts.token,
          provider,
          localOwner: () => provider.owner(),
          meta,
          installId: INSTALL_ID,
          publicOrigin: () => `http://127.0.0.1:${port}`,
          mcp: async (_req, res) => { res.writeHead(500).end(); },
          instanceRoutes: async () => false,
        });
        return front.listener;
      },
      wrapUpgrade: (req, socket, next) => {
        if (front === undefined) { socket.destroy(); return; }
        front.upgrade(req, socket, next);
      },
    });
    port = handle.port;
  });

  afterAll(async () => {
    await handle?.close();
  });

  // hostRequest sends the fixture's x-dm-principal-* "session" headers by default; the front must
  // strip them, so getting the owner's id back proves strip-then-stamp.
  it("discovery returns the internal token to a same-origin page", async () => {
    const r = await hostRequest({ port, path: "/__draftmesh/discovery", headers: { "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body) as { token: string };
    expect(body.token).toBe(handle.token);
  });

  it("GET /v1/info with the discovered token → 200", async () => {
    const d = await hostRequest({ port, path: "/__draftmesh/discovery" });
    const { token } = JSON.parse(d.body) as { token: string };
    const r = await hostRequest({ port, path: "/v1/info", token });
    expect(r.status).toBe(200);
  });

  it("GET /v1/identity with the token → the local owner's principal id, not the client's", async () => {
    const r = await hostRequest({ port, path: "/v1/identity", token: handle.token });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body) as { principalId: string };
    expect(body.principalId).toBe(owner.id);
  });

  it("GET /v1/identity without the token → 401", async () => {
    const r = await hostRequest({ port, path: "/v1/identity" });
    expect(r.status).toBe(401);
  });

  it("GET /v1/auth/me → 404 (provider none has no signed-in surface)", async () => {
    const r = await hostRequest({ port, path: "/v1/auth/me", token: handle.token });
    expect(r.status).toBe(404);
  });

  it("a foreign Host → 421 before host.ts", async () => {
    const r = await hostRequest({ port, path: "/v1/info", token: handle.token, host: "evil.example" });
    expect(r.status).toBe(421);
  });
});
