// MSW-backed fetch stub for apps/web tests (#1407 Phase 3, plan
// plans/2026-11-15-msw-routed-fetch.md in DraftMesh Docs).
//
// `mswFetch(...handlers)` returns a `vi.fn<typeof fetch>` to inject as a
// `fetchFn`. Each request is resolved with MSW's `getResponse` against the
// test's own handlers first, then DEFAULT_HANDLERS. No global fetch is patched,
// so every test's network stays private to that test.
//
// Handlers match EXACT paths, which is why this replaced the old prefix-matching
// `routedFetch` and its "isUndeclared…Route" guards (#1407 Phase 3): a doc-scoped suffix route
// (`…/docs/a.md/agents`) is a different path from the document
// (`…/docs/a.md`), so the document's handler can never answer it. Never declare
// a trailing `docs/*` wildcard — that brings the swallow straight back.
//
// MSW ignores the query string when matching. Stage by query inside the
// resolver (`new URL(request.url).searchParams`); a resolver that returns
// `undefined` falls through to the next handler on the same path.
//
// Write paths as `*/v1/...` so any test origin matches, and write them encoded
// exactly as the request carries them (MSW matches the encoded path: a doc
// named `my notes.md` is declared `…/docs/my%20notes.md`).
//
// The markers sweep (#1167 D3) fires `?status=open` and
// `?status=resolved&type=question` on ONE path. A test declaring `…/markers`
// answers both unless its resolver checks `status`.

import { vi } from "vitest";
import { getResponse, http, type RequestHandler } from "msw";
import { featureUnavailableResponse, identityResponse } from "./helpers";

const unavailable = () => featureUnavailableResponse();

/**
 * What the shell fires on mount against a host that lacks a surface. A test
 * that declares one of these paths wins, because declared handlers run first.
 * Add a row here only for a route the shell fires without the test asking.
 */
export const DEFAULT_HANDLERS: RequestHandler[] = [
  // Doc-scoped probes (#209, #250).
  http.all("*/v1/workspaces/:ws/docs/*/reviewers", unavailable),
  http.all("*/v1/workspaces/:ws/docs/*/questions", unavailable),
  // Workspace-scoped (#246, #406, #633, #707, #1184, wave A).
  http.all("*/v1/workspaces/:ws/map", unavailable),
  http.all("*/v1/workspaces/:ws/markers", unavailable),
  http.all("*/v1/workspaces/:ws/conflicts", unavailable),
  // The mention roster: 501 leaves it null, as the old listing-prefix swallow did.
  http.get("*/v1/workspaces/:ws/mentionables", unavailable),
  http.all("*/v1/workspaces/:ws/memory", unavailable),
  http.all("*/v1/workspaces/:ws/memory/decide", unavailable),
  http.all("*/v1/workspaces/:ws/import", unavailable),
  http.all("*/v1/workspaces/:ws/export", unavailable),
  // Shell probes on mount.
  http.get("*/v1/identity", () => identityResponse()),
  http.get(
    "*/v1/auth/me",
    () =>
      new Response(JSON.stringify({ code: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })
  ),
  http.get("*/v1/cloud/session", unavailable),
];

/**
 * A `fetchFn` that answers from `handlers`, then DEFAULT_HANDLERS. An
 * unmatched request rejects with a TypeError, like a network failure, so a
 * missing stub surfaces.
 */
export function mswFetch(...handlers: RequestHandler[]): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const response = await getResponse([...handlers, ...DEFAULT_HANDLERS], request);
    if (response === undefined) {
      const url = new URL(request.url);
      throw new TypeError(`mswFetch: no handler for ${request.method} ${url.pathname}${url.search}`);
    }
    return response;
  });
}
