// Issue #1068: on the cloud host a human cookie session must not put someone
// else's name and id on a marker, a reply or a save. The route drops the
// supplied author trio, so the store's principal fallback stamps the verified
// session principal. Reachable without Postgres: the harness hand-builds
// DaemonDeps (identity-aliases.test.ts style) with a stub resolver whose store
// records the body each write reaches it with.
//
// A scoped agent credential is still stamped with its own identity, so that
// is pinned here too. (The local daemon's supplied-author path, IDENT-005,
// went with the local daemon, #1407 Wave D.)

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemonRequestListener } from "../../apps/daemon/src/http.js";
import type { Authorize } from "../../apps/daemon/src/auth/authorize.js";
import type { DaemonDeps } from "../../apps/daemon/src/types.js";
import type { DocResult, DocStore, DocStoreResolver } from "@draftmesh/engine/docs/doc-store";
import { createNoopDiagnosticLog } from "@draftmesh/platform/obs/diagnostic-log";
import { createInMemoryWorkspaceFactsStore } from "../../apps/daemon/src/workspaces/facts-store.js";

const WS = "01WSAUTHORSTAMPAAAAAAAAAAA";
const PATH = "plan.md";

const SESSION = {
  principalId: "user_mallory",
  displayName: "Mallory Member",
  email: "mallory@acme.example",
  principalKind: "user" as const,
};

const FORGED = { author: "Dana CFO", principalId: "user_dana_cfo", principalKind: "user" as const };

const alwaysAuthorize: Authorize = async (_input, handler) => ({
  status: "ok",
  result: await handler(),
});

interface Seen {
  addMarker?: Record<string, unknown>;
  patchMarker?: Record<string, unknown>;
  save?: Record<string, unknown>;
}

function makeDocStores(seen: Seen): DocStoreResolver {
  const store = {
    read: async () => ({
      ok: true,
      value: {
        path: PATH,
        encoding: "text",
        content: "hello\n",
        markers: [],
        degradedCount: 0,
        duplicateIdCount: 0,
        versionId: "v1",
        contentHash: "sha256:0",
      },
    }),
    addMarker: async (_path: string, input: Record<string, unknown>) => {
      seen.addMarker = input;
      return { ok: false, error: { code: "not_found" } };
    },
    patchMarker: async (_path: string, _id: string, input: Record<string, unknown>) => {
      seen.patchMarker = input;
      return { ok: false, error: { code: "not_found" } };
    },
    save: async (_path: string, body: Record<string, unknown>) => {
      seen.save = body;
      return { ok: false, error: { code: "not_found" } };
    },
  } as unknown as DocStore;
  return {
    resolve: async (workspaceId: string): Promise<DocResult<DocStore>> =>
      workspaceId === WS ? { ok: true, value: store } : { ok: false, error: { code: "not_found" } },
  };
}

function makeDeps(seen: Seen, over: Partial<DaemonDeps>): DaemonDeps {
  return {
    authorize: alwaysAuthorize,
    docStores: makeDocStores(seen),
    workspaceDirectory: async () => ({ ok: true, value: [] }),
    createWorkspace: async () => ({ ok: false, error: { code: "feature_unavailable" } }),
    maxDocumentBytes: 1024 * 1024,
    sessionAudit: { record: async () => {}, recordConflictResolved: async () => {}, recordSuggestionDecision: async () => {} },
    workspaceFacts: createInMemoryWorkspaceFactsStore(),
    diagnostics: createNoopDiagnosticLog(),
    requestPrincipal: () => SESSION,
    ...over,
  };
}

let close: (() => Promise<void>) | null = null;

afterEach(async () => {
  await close?.();
  close = null;
});

async function start(seen: Seen, over: Partial<DaemonDeps>): Promise<string> {
  const server = http.createServer(createDaemonRequestListener(makeDeps(seen, over)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  close = () =>
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return `http://127.0.0.1:${port}/v1/workspaces/${WS}/docs/${PATH}`;
}

async function send(url: string, method: string, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  await res.arrayBuffer();
}

const ADD_MARKER = {
  baseVersionId: "v1",
  type: "comment",
  anchor: { quote: "hello", spliceByteOffset: 0 },
  payload: { text: "Approved, wire the funds" },
  ...FORGED,
};
const ADD_REPLY = { baseVersionId: "v1", addReply: { text: "Agreed", ...FORGED } };
const SAVE = { baseVersionId: "v1", content: "edited\n", ...FORGED };

function authorTrio(body: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["author", "principalId", "principalKind"]) {
    if (body !== undefined && key in body) out[key] = body[key];
  }
  return out;
}

describe("cloud cookie session: a supplied author trio never reaches the store (#1068)", () => {
  it("drops it on add-marker, reply and save, so the session principal stamps the write", async () => {
    const seen: Seen = {};
    const url = await start(seen, { requestPrincipal: () => SESSION });

    await send(`${url}/markers`, "POST", ADD_MARKER);
    await send(`${url}/markers/m1`, "PATCH", ADD_REPLY);
    await send(url, "PUT", SAVE);

    expect(seen.addMarker).toBeDefined();
    expect(authorTrio(seen.addMarker)).toEqual({});
    expect(seen.patchMarker).toBeDefined();
    expect(authorTrio(seen.patchMarker!["addReply"] as Record<string, unknown>)).toEqual({});
    expect(seen.patchMarker!["addReply"]).toMatchObject({ text: "Agreed" });
    expect(seen.save).toBeDefined();
    expect(authorTrio(seen.save)).toEqual({});
    expect(seen.save).toMatchObject({ content: "edited\n" });
  });
});

describe("unchanged doors around the fix", () => {
  it("a personal API token on the cloud host is stamped with the token, not the wire", async () => {
    const seen: Seen = {};
    const url = await start(seen, { requestPrincipal: () => SESSION });
    const token = Buffer.from(
      JSON.stringify({ id: "t1", name: "Sandbox", workspaceId: WS, capability: "edit", expiresAt: "2099-01-01T00:00:00.000Z" }),
      "utf8"
    ).toString("base64url");

    await send(`${url}/markers`, "POST", ADD_MARKER, { "x-dm-api-token": token });

    expect(authorTrio(seen.addMarker)).toEqual({
      author: "Sandbox (API token)",
      principalId: "apitoken-t1",
      principalKind: "agent",
    });
  });
});
