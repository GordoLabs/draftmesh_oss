import type { JSX } from "react";
import { App } from "../../src/App";
import { createConnectionStore } from "../../src/connection/connection-store";
import { registerOpaqueRenderer } from "../../src/viewer/renderer-registry";
import type { OpaqueRendererProps } from "../../src/viewer/renderer-registry";

// Opaque-document viewer shell e2e harness (#141): mounts the REAL App tree
// against an in-page fake daemon (the deep-link-app.tsx pattern) whose routes
// include a BINARY document — the #139 metadata envelope on the plain doc GET
// and the exact bytes behind `?raw=1`. The `renderer` query param drives the
// registry through the same public `registerOpaqueRenderer` door a production
// per-format renderer would use:
//
//   (absent)   — no renderer registered → the shell's fallback state
//   fixture    — a renderer that renders the fetched bytes' length
//   throwing   — a renderer that throws mid-render → fallback via the boundary
//
// `window.__rawFetches` counts `?raw=1` requests so the spec can assert the
// lazy-bytes invariant (INV-5) instead of trusting the store's word for it.

const WS = "ws-e2e-opaque";
const DOC_PATH = "report.docx";

// A ZIP-container-shaped byte fixture (PK\x03\x04 magic) — never valid UTF-8
// round-trippable content, which is the point of the format.
const RAW_BYTES = new Uint8Array([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0xff, 0xfe,
  0x00, 0x01, 0x02, 0x03, 0x80, 0x81, 0x82, 0x83, 0x50, 0x4b, 0x05, 0x06,
]);

declare global {
  interface Window {
    __rawFetches: number;
  }
}
window.__rawFetches = 0;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function notFound(): Response {
  return new Response(JSON.stringify({ code: "not_found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}

/** In-page fake daemon — exactly the routes the shell flow needs. */
const fakeFetch: typeof fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const pathname = url.pathname;

  if (pathname === "/v1/info") {
    return json({ version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "device-e2e" });
  }
  if (pathname === "/v1/identity") {
    return json({
      principalId: "p-e2e",
      displayName: "E2E User",
      email: "e2e@example.com",
      principalKind: "user",
    });
  }
  if (pathname === "/v1/auth/me") {
    return notFound();
  }
  if (pathname === "/v1/workspaces") {
    return json([
      {
        ws: WS,
        path: "/tmp/e2e-opaque",
        state: "local_only",
        syncEnabled: false,
        availability: "available",
        preexistingGitDetected: false,
        writesNotice: "DraftMesh saves your documents as plain markdown files in this folder.",
      },
    ]);
  }
  if (pathname === `/v1/workspaces/${WS}/docs/${DOC_PATH}/history`) {
    return json({
      items: [
        { versionId: "V1", when: "2 hours ago", whatChanged: "Saved version", principal: "E2E User" },
      ],
      nextCursor: null,
      hasMore: false,
    });
  }
  if (pathname === `/v1/workspaces/${WS}/docs/${DOC_PATH}`) {
    if (url.searchParams.get("raw") === "1") {
      window.__rawFetches += 1;
      return new Response(RAW_BYTES.slice().buffer as ArrayBuffer, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="report.docx"',
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    }
    // The #139 bounded metadata envelope — never bytes on the JSON read.
    return json({
      path: DOC_PATH,
      encoding: "binary",
      byteSize: RAW_BYTES.length,
      versionId: "V1",
      contentHash: "e2e-hash",
    });
  }
  if (pathname === `/v1/workspaces/${WS}/docs`) {
    return json({
      docs: [{ path: DOC_PATH, byteSize: RAW_BYTES.length, modifiedAt: "2026-08-30T10:00:00.000Z" }],
      nextCursor: null,
    });
  }

  throw new TypeError(`opaque-doc-app harness: no route for ${pathname}${url.search}`);
};

function FixtureRenderer(props: OpaqueRendererProps): JSX.Element {
  return (
    <div data-testid="fixture-preview">
      {props.format}:{props.path}:{props.bytes.length}
    </div>
  );
}

function ThrowingRenderer(): JSX.Element {
  throw new Error("fixture parse failure");
}

function registerFromQuery(): void {
  const which = new URLSearchParams(window.location.search).get("renderer");
  if (which === "fixture") {
    registerOpaqueRenderer("docx", async () => ({ default: FixtureRenderer }));
  } else if (which === "throwing") {
    registerOpaqueRenderer("docx", async () => ({ default: ThrowingRenderer }));
  }
}

export function OpaqueDocAppHarness() {
  // Registration precedes the App mount so the loadDoc → store.open pass sees
  // the entry — the same ordering a production renderer module has (registered
  // at import time in the desktop chunk).
  registerFromQuery();
  const store = createConnectionStore({
    discovery: { load: async () => ({ port: 4545, token: "e2e-harness-token" }) },
    fetchFn: fakeFetch,
  });
  return <App store={store} />;
}
