import { App } from "../../src/App";
import { createConnectionStore } from "../../src/connection/connection-store";

// Command-palette (SEARCH Phase B) e2e harness: mounts the REAL App tree
// against an in-page fake daemon, exactly like deep-link-app.tsx. The full App
// is required because everything the palette needs above it —
// the Cmd/Ctrl-K accelerator, `paletteDocs`, `onPaletteActivate`, and the
// `pendingOffset` forwarding into DocumentView — lives in ProtectedShell
// (connection-screens.tsx), one level above DocumentView.
//
// This is a SEPARATE harness rather than an extension of deep-link-app.tsx:
// the palette needs several documents and a POST /v1/workspaces/{ws}/search
// route, and growing the deep-link fixture that way would perturb a workspace
// two already-passing specs assert against.
//
// The workspace is selected by the ordinary `?openWs=` boot parameter
// (`/?mount=search-palette-app&openWs=ws-e2e-search`) — no document is opened,
// so each spec starts from the same "workspace selected, nothing open" state
// the palette is normally invoked from.

const WS = "ws-e2e-search";

// Body text between the headings so the "## Rollback Procedure" target isn't
// the very next line, paired with a short Playwright viewport (see
// search-palette.spec.ts) so a real scroll is required to bring it into view.
// Kept SHORT deliberately, as in deep-link-app.tsx: the whole document is
// projected on first paint while a real scroll is still required.
const FILLER = Array.from(
  { length: 6 },
  (_, i) => `Filler paragraph ${i + 1} of the deploy section.`
).join("\n\n");

export const RUNBOOK_PATH = "runbook.md";
export const RUNBOOK_CONTENT =
  "# Runbook\n\nIntro paragraph before any heading.\n\n" +
  "## Deploy Steps\n\n" +
  `${FILLER}\n\n` +
  "## Rollback Procedure\n\n" +
  "Revert the release and confirm the previous build is serving traffic.\n";

const MEETING_PATH = "notes/meeting-notes.md";
const MEETING_CONTENT =
  "# Meeting notes\n\nAttendees discussed the release calendar and nothing else.\n";

const ARCH_PATH = "architecture.md";
const ARCH_CONTENT = "# Architecture\n\nOne service, one database, no surprises.\n";

const DOCS: Record<string, string> = {
  [RUNBOOK_PATH]: RUNBOOK_CONTENT,
  [MEETING_PATH]: MEETING_CONTENT,
  [ARCH_PATH]: ARCH_CONTENT,
};

/**
 * The offset the fake text search reports for the "rollback" query.
 *
 * Derived with indexOf against the REAL content above (never a hard-coded
 * number) and pointed at the word inside the `## Rollback Procedure` heading —
 * which is what a genuine text search returns for a term that occurs in a
 * heading line. Landing on a heading is what makes the transient
 * `dm-section-highlight` deterministic in this spec; see the note in
 * search-palette.spec.ts about mid-paragraph hits.
 */
const ROLLBACK_OFFSET = RUNBOOK_CONTENT.indexOf("Rollback Procedure");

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

/** Deterministic stand-in for the engine's text search: the only query this
 *  fixture matches is "rollback" (case-insensitive, substring). Everything else
 *  is an honest zero-hit `loaded` result, so a spec that types a file-name
 *  fragment gets Files hits and an empty Text-matches section rather than
 *  accidental noise. */
function textSearch(query: string): { path: string; score: number; snippet: string; offset: number; matchCount: number }[] {
  if (!query.toLowerCase().includes("rollback")) return [];
  return [
    {
      path: RUNBOOK_PATH,
      score: 1,
      snippet: "## Rollback Procedure — revert the release and confirm…",
      offset: ROLLBACK_OFFSET,
      matchCount: 1,
    },
  ];
}

/** In-page fake daemon — no network. Serves exactly the routes App/
 *  ProtectedShell need to boot, list one workspace, list/read three documents,
 *  and answer one text search. */
const fakeFetch: typeof fetch = async (input, init) => {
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
        path: "/tmp/e2e-search",
        state: "local_only",
        syncEnabled: false,
        availability: "available",
        preexistingGitDetected: false,
        writesNotice: "DraftMesh saves your documents as plain markdown files in this folder.",
      },
    ]);
  }
  if (pathname === `/v1/workspaces/${WS}/search`) {
    // The query travels in the BODY (search-store.ts keeps prose out of URLs),
    // and connection-store's DaemonRequest calls fetchFn(url, init) — so the
    // body is on `init`, not on a Request object.
    let query = "";
    try {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query?: unknown };
      if (typeof body.query === "string") query = body.query;
    } catch {
      query = "";
    }
    return json({ mode: "text", hits: textSearch(query), truncated: false });
  }
  if (pathname === `/v1/workspaces/${WS}/docs`) {
    return json({
      // `nextCursor: null` matters: useWorkspaceDocs reports `loading: true`
      // while a cursor remains, and the palette then renders "Loading this
      // workspace's files…" in place of the name hits.
      docs: Object.entries(DOCS).map(([path, content]) => ({
        path,
        byteSize: content.length,
        modifiedAt: "2026-07-28T10:00:00.000Z",
      })),
      nextCursor: null,
    });
  }
  const docMatch = pathname.startsWith(`/v1/workspaces/${WS}/docs/`)
    ? decodeURIComponent(pathname.slice(`/v1/workspaces/${WS}/docs/`.length))
    : null;
  if (docMatch !== null && Object.hasOwn(DOCS, docMatch)) {
    return json({
      path: docMatch,
      content: DOCS[docMatch],
      markers: [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId: "V0",
    });
  }

  throw new TypeError(`search-palette-app harness: no route for ${pathname}`);
};

export function SearchPaletteAppHarness() {
  const store = createConnectionStore({
    discovery: { load: async () => ({ port: 4545, token: "e2e-harness-token" }) },
    fetchFn: fakeFetch,
  });
  return <App store={store} />;
}
