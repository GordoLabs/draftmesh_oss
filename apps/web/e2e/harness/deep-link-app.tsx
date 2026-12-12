import { App } from "../../src/App";
import { createConnectionStore } from "../../src/connection/connection-store";

// Section deep-link e2e harness: mounts the REAL App tree (workspace picker,
// document view, deep-link boot reader — the same as production) against an
// in-page fake daemon, no real network at all (same "no real backend, just an
// in-page fetch stub" approach as editor-shell.tsx's harness). The full App
// is required (not a bare EditorShell mount) because the deep-link
// consume path — reading `?openWs=&doc=#section` from the boot URL,
// auto-selecting the workspace, opening the doc, and resolving/revealing the
// section — lives in connection-screens.tsx's ProtectedShell, one level above
// EditorShell.
//
// The URL itself carries the deep link (e.g.
// `/?mount=deep-link-app&openWs=ws-e2e-deep-link&doc=guide.md#second-section`)
// exactly like a real shared link would — this harness doesn't simulate that
// separately, it just serves the workspace/doc the link points at.

const WS = "ws-e2e-deep-link";
const DOC_PATH = "guide.md";

// A little body text between sections so the target heading isn't the very
// next line — the e2e spec pairs this with a short Playwright viewport (see
// section-deep-link.spec.ts) so the heading starts off-screen and a real
// scroll is required. Kept short so the whole document is projected on first
// paint (well under the progressive-projection head, #1451 U1b) while still
// requiring a real scroll under the narrow test viewport.
const FILLER = Array.from({ length: 6 }, (_, i) => `Filler paragraph ${i + 1} of the first section.`).join(
  "\n\n"
);
export const DOC_CONTENT =
  "# Guide\n\nIntro paragraph before any heading.\n\n" +
  "## First Section\n\n" +
  `${FILLER}\n\n` +
  "## Second Section\n\n" +
  "Content in the second section — the deep-link target.\n";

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

/** In-page fake daemon — no network. Serves exactly the routes App/ProtectedShell
 *  need to boot, list one workspace, and read one document. */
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
        path: "/tmp/e2e-deep-link",
        state: "local_only",
        syncEnabled: false,
        availability: "available",
        preexistingGitDetected: false,
        writesNotice: "DraftMesh saves your documents as plain markdown files in this folder.",
      },
    ]);
  }
  if (pathname === `/v1/workspaces/${WS}/docs/${DOC_PATH}`) {
    return json({
      path: DOC_PATH,
      content: DOC_CONTENT,
      markers: [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId: "V0",
    });
  }
  if (pathname === `/v1/workspaces/${WS}/docs`) {
    return json({
      docs: [{ path: DOC_PATH, byteSize: DOC_CONTENT.length, modifiedAt: "2026-07-08T10:00:00.000Z" }],
      nextCursor: null,
    });
  }

  throw new TypeError(`deep-link-app harness: no route for ${pathname}`);
};

export function DeepLinkAppHarness() {
  const store = createConnectionStore({
    discovery: { load: async () => ({ port: 4545, token: "e2e-harness-token" }) },
    fetchFn: fakeFetch,
  });
  return <App store={store} />;
}
