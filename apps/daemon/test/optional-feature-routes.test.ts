// Phase 7 (p7-interfaces §4): an HTTP route whose feature needs an optional
// package this install lacks answers 501 feature_unavailable with the install
// hint, never a 500. The listener setup is copied from
// test/daemon/workspace-export-bounds.test.ts.
//
// The HTML frame route the brief also names was removed in Phase 1, so only
// the document export is covered here.

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonRequestListener } from "../src/http.js";
import type { Authorize } from "../src/auth/authorize.js";
import type { DaemonDeps } from "../src/types.js";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { installRequestTimeoutExemption } from "../src/host/request-timeout-exemption.js";
import { createNoopDiagnosticLog } from "@draftmesh/platform/obs/diagnostic-log";
import { createInMemoryWorkspaceFactsStore } from "../src/workspaces/facts-store.js";
import { OptionalModuleMissingError } from "@draftmesh/platform/optional-module";
import { installPdfFontPack, readPdfFontPackStatus } from "../src/export/pdf-font-pack.js";

// Packages this test pretends are not installed. importOptional is otherwise real.
const absent = new Set<string>();
vi.mock("@draftmesh/platform/optional-module", async (importOriginal) => {
  const real = await importOriginal<typeof import("@draftmesh/platform/optional-module")>();
  return {
    ...real,
    importOptional: async <T,>(name: string, feature: string, load: () => Promise<T>): Promise<T> => {
      if (absent.has(name)) throw new real.OptionalModuleMissingError(name, feature);
      return real.importOptional(name, feature, load);
    },
  };
});

const WS = "01WSOPTIONALFEATUREAAAAAAA";
const alwaysAuthorize: Authorize = async (_input, handler) => ({ status: "ok", result: await handler() });

const stops: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterEach(async () => {
  absent.clear();
  for (const stop of stops.splice(0)) await stop();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function textStore(): DocStore {
  return {
    read: async () => ({ ok: true, value: { encoding: "text", content: "# Notes\n\nHello.\n", versionId: "v-1" } }),
  } as unknown as DocStore;
}

async function listen(store: DocStore, exportRenderer?: DaemonDeps["exportRenderer"]): Promise<number> {
  const deps: DaemonDeps = {
    authorize: alwaysAuthorize,
    docStores: {
      resolve: async (workspaceId) =>
        workspaceId === WS ? { ok: true, value: store } : { ok: false, error: { code: "not_found" } },
    },
    workspaceDirectory: async () => ({ ok: true, value: [] }),
    createWorkspace: async () => ({ ok: false, error: { code: "feature_unavailable" } }),
    maxDocumentBytes: 1024 * 1024,
    sessionAudit: { record: async () => {}, recordConflictResolved: async () => {}, recordSuggestionDecision: async () => {} },
    workspaceFacts: createInMemoryWorkspaceFactsStore(),
    diagnostics: createNoopDiagnosticLog(),
    requestPrincipal: () => ({ principalId: "stub", displayName: "Stub User", email: null, principalKind: "user" as const }),
    ...(exportRenderer !== undefined ? { exportRenderer } : {}),
  };
  const server = http.createServer(createDaemonRequestListener(deps));
  installRequestTimeoutExemption(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return (server.address() as AddressInfo).port;
}

const exportUrl = (port: number, format: string): string =>
  `http://127.0.0.1:${port}/v1/workspaces/${WS}/docs/notes.md?export=${format}`;

describe("document export with an optional package missing", () => {
  it("a renderer missing pdfkit answers 501 feature_unavailable with the install hint", async () => {
    const port = await listen(textStore(), async () => {
      throw new OptionalModuleMissingError("pdfkit", "PDF export");
    });
    const res = await fetch(exportUrl(port, "pdf"));
    expect(res.status).toBe(501);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("feature_unavailable");
    expect(body.message).toContain("npm i -g pdfkit");
    expect(body.message).toBe(new OptionalModuleMissingError("pdfkit", "PDF export").message);
  });

  it("any other renderer failure is still a 500", async () => {
    const port = await listen(textStore(), async () => {
      throw new Error("renderer exploded");
    });
    const res = await fetch(exportUrl(port, "pdf"));
    expect(res.status).toBe(500);
    expect(((await res.json()) as { code: string }).code).toBe("server_error");
  });

  it("the real exporter: PDF answers 501 without pdfkit, Word export is unaffected", async () => {
    absent.add("pdfkit");
    const port = await listen(textStore());
    const pdf = await fetch(exportUrl(port, "pdf"));
    expect(pdf.status).toBe(501);
    const body = (await pdf.json()) as { code: string; message: string };
    expect(body.code).toBe("feature_unavailable");
    expect(body.message).toContain("PDF export needs the optional package pdfkit");

    const docx = await fetch(exportUrl(port, "docx"));
    expect(docx.status).toBe(200);
    expect(docx.headers.get("content-type")).toContain("wordprocessingml");
    const bytes = new Uint8Array(await docx.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x50, 0x4b]); // a zip ("PK")
  });

  it("the real exporter renders a PDF when pdfkit is installed", async () => {
    const port = await listen(textStore());
    const pdf = await fetch(exportUrl(port, "pdf"));
    expect(pdf.status).toBe(200);
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });
});

describe("the PDF font pack with pdfkit missing", () => {
  it("status still answers (not installed) and install refuses before any download", async () => {
    absent.add("pdfkit");
    const stateDir = await mkdtemp(join(tmpdir(), "dm-optional-fonts-"));
    dirs.push(stateDir);
    await expect(readPdfFontPackStatus(stateDir)).resolves.toMatchObject({ installed: false });
    const fetchImpl = vi.fn(async () => new Response("never"));
    const err = await installPdfFontPack({ stateDir, fetchImpl: fetchImpl as unknown as typeof fetch }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OptionalModuleMissingError);
    expect((err as OptionalModuleMissingError).packageName).toBe("pdfkit");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
