import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonHostListener } from "../../apps/daemon/src/host/host.js";
import { createDaemonRequestListener } from "../../apps/daemon/src/http.js";
import type { Authorize } from "../../apps/daemon/src/auth/authorize.js";
import type { DaemonDeps } from "../../apps/daemon/src/types.js";
import type { DocStore, SaveDocBody } from "@draftmesh/engine/docs/doc-store";
import { createNoopDiagnosticLog } from "@draftmesh/platform/obs/diagnostic-log";
import { createInMemoryWorkspaceFactsStore } from "../../apps/daemon/src/workspaces/facts-store.js";

const WS = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const PATH = "notes/plan.md";
const TOKEN = "owner-token";

const alwaysAuthorize: Authorize = async (_input, handler) => ({
  status: "ok",
  result: await handler(),
});

interface Harness {
  base: string;
  close: () => Promise<void>;
  resolve: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.close();
});

async function startHarness(maxDocumentBytes = 1024): Promise<Harness> {
  const save = vi.fn(async () => ({ ok: true as const, value: { versionId: "v2" } }));
  const store = { save } as unknown as DocStore;
  const resolve = vi.fn(async () => ({ ok: true as const, value: store }));
  const deps: DaemonDeps = {
    authorize: alwaysAuthorize,
    docStores: { resolve },
    workspaceDirectory: async () => ({ ok: true, value: [] }),
    createWorkspace: async () => ({ ok: false, error: { code: "feature_unavailable" } }),
    maxDocumentBytes,
    sessionAudit: {
      record: async () => {},
      recordConflictResolved: async () => {},
      recordSuggestionDecision: async () => {},
    },
    workspaceFacts: createInMemoryWorkspaceFactsStore(),
    diagnostics: createNoopDiagnosticLog(),
    requestPrincipal: () => ({
      principalId: "stub",
      displayName: "Stub User",
      email: null,
      principalKind: "user" as const,
    }),
  };

  const server = http.createServer(
    createDaemonHostListener({
      inner: createDaemonRequestListener(deps),
      token: TOKEN,
      info: { version: "test", engine: {}, deviceId: "device" },
    })
  );
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;
  const harness: Harness = {
    base: `http://127.0.0.1:${port}`,
    resolve,
    save,
    close: () =>
      new Promise<void>((resolveClose, reject) =>
        server.close((error) => (error ? reject(error) : resolveClose()))
      ),
  };
  harnesses.push(harness);
  return harness;
}

async function put(
  harness: Harness,
  body: BodyInit,
  contentEncoding?: string
): Promise<Response> {
  return fetch(`${harness.base}/v1/workspaces/${WS}/docs/${PATH}`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      ...(contentEncoding === undefined ? {} : { "content-encoding": contentEncoding }),
    },
    body,
  });
}

describe("document PUT gzip request bodies (#519)", () => {
  it("rejects an unauthenticated compressed request before decoding or resolving a store", async () => {
    const harness = await startHarness();
    const response = await fetch(`${harness.base}/v1/workspaces/${WS}/docs/${PATH}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: Buffer.from("not gzip"),
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ code: "unauthorized" });
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.save).not.toHaveBeenCalled();
  });

  it("sends compressed and plain envelopes through the same unchanged save body", async () => {
    const harness = await startHarness();
    const writeBody: SaveDocBody = {
      content: "# Plan\nUnicode 雪 and <!-- @draftmesh{\\\"id\\\":\\\"m1\\\"} --> markers.\n",
      baseVersionId: "v1",
    };
    const json = JSON.stringify(writeBody);

    const compressed = await put(harness, gzipSync(Buffer.from(json, "utf8")), "GZip");
    expect(compressed.status).toBe(200);
    expect(harness.save).toHaveBeenCalledTimes(1);
    expect(harness.save.mock.calls[0]?.[1]).toEqual(writeBody);

    harness.save.mockClear();
    const plain = await put(harness, json);
    expect(plain.status).toBe(200);
    expect(harness.save).toHaveBeenCalledTimes(1);
    expect(harness.save.mock.calls[0]?.[1]).toEqual(writeBody);
  });

  it.each([
    ["unsupported encoding", Buffer.from("{}"), "br"],
    ["multiple encodings", gzipSync(Buffer.from("{}")), "gzip, br"],
    ["malformed gzip", Buffer.from("not gzip"), "gzip"],
    ["truncated gzip", gzipSync(Buffer.from('{"content":"x","baseVersionId":"v1"}')).subarray(0, 8), "gzip"],
  ])("rejects %s with typed 400 before resolving a store", async (_name, body, encoding) => {
    const harness = await startHarness();
    const response = await put(harness, body, encoding);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: "bad_request" });
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.save).not.toHaveBeenCalled();
  });

  it("rejects compressed-byte overflow before resolving a store", async () => {
    const harness = await startHarness(64);
    const envelopeCap = Math.ceil((64 * 4) / 3) + 16 * 1024;
    const response = await put(harness, Buffer.alloc(envelopeCap + 1, 0xab), "gzip");
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: "payload_too_large" });
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.save).not.toHaveBeenCalled();
  });

  it("rejects expanded-byte overflow before resolving a store", async () => {
    const harness = await startHarness(64);
    const envelopeCap = Math.ceil((64 * 4) / 3) + 16 * 1024;
    const json = JSON.stringify({ content: "a".repeat(envelopeCap), baseVersionId: "v1" });
    const compressed = gzipSync(Buffer.from(json, "utf8"));
    expect(compressed.byteLength).toBeLessThan(envelopeCap);

    const response = await put(harness, compressed, "gzip");
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: "payload_too_large" });
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.save).not.toHaveBeenCalled();
  });

  it("does not decode gzip on a sibling document route", async () => {
    const harness = await startHarness();
    const json = JSON.stringify({ baseVersionId: "v1", src: "image.png", alt: "Image" });
    const response = await fetch(
      `${harness.base}/v1/workspaces/${WS}/docs/${PATH}/embed-image`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
          authorization: `Bearer ${TOKEN}`,
        },
        body: gzipSync(Buffer.from(json, "utf8")),
      }
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ code: "bad_request" });
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.save).not.toHaveBeenCalled();
  });
});
