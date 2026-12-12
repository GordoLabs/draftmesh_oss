/**
 * Helpers for reading and building shareable deep-link URLs, in two shapes:
 *   - document/section: `?openWs=<ws>&doc=<docPath>#<section>`
 *   - comment:          `?openWs=<ws>&doc=<docPath>&marker=<markerId>`
 *   - directory:        `?openWs=<ws>&dir=<dirPath>`
 *   - workspace Home:   `?openWs=<ws>` (issue #468 — no `doc`, no `dir`)
 *
 * The comment shape is the document shape plus one param, so it is parsed by
 * `parseDeepLink` too rather than by a third function. When a URL carries
 * BOTH `marker` and `#section`, the MARKER wins and the fragment is ignored:
 * two reveal pipelines racing over the same scroll is a coin flip, and the
 * more specific intent should decide it (see the boot effect in
 * connection-screens.tsx).
 *
 * The two are parsed by SEPARATE functions on purpose. `doc` stays required
 * for `parseDeepLink` — making it optional would let a dir-only link satisfy
 * the document boot path and open a document with an empty path.
 * When a URL carries both, `doc` wins (see the boot effects in
 * connection-screens.tsx).
 *
 * SECURITY NOTE: the parsed `ws` and `docPath` are untrusted URL input.
 * `parseDeepLink` performs only structural parsing — it never throws and
 * never validates `ws`/`docPath` against real data. Callers MUST check the
 * returned `ws` against the loaded workspace list (and treat `docPath`
 * accordingly) before acting on it.
 *
 * Both functions are pure and side-effect-free (no window access).
 */

// The BUILDER (and the DeepLink shape) live in @draftmesh/contracts since
// issue #43: the server's invitation email mints the same URL this client
// copies, and two builders would be two ways to drift. Re-exported here so
// every existing import keeps working; the parsers below stay client-only.
import type { DeepLink } from "@draftmesh/contracts";
export { buildDeepLinkHref, type DeepLink } from "@draftmesh/contracts";

/**
 * Parse `href` (e.g. `'http://host/?openWs=acme&doc=specs/plan.md#retention'`)
 * into a `DeepLink`. Returns `{ ok: false }` — never throws — when `openWs`
 * or `doc` is absent or empty. `section` is the URL fragment (without `#`),
 * or `null` when there is no fragment.
 *
 * `marker` (the comment deep link, `&marker=<markerId>`) is OMITTED from the
 * returned object when the param is absent, empty, or whitespace-only — not
 * set to `undefined`. Two reasons: `?marker=` must read as "no marker" rather
 * than as an id of `""` (which would fire a spurious not-found notice on
 * every such link), and an omitted key keeps `toStrictEqual` assertions on
 * the pre-existing shape honest.
 *
 * Like `ws`/`docPath`, `marker` is UNTRUSTED structural output: the caller
 * must resolve it against the document's real annotation set before acting.
 */
export function parseDeepLink(href: string): { ok: true; value: DeepLink } | { ok: false } {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { ok: false };
  }

  const ws = url.searchParams.get("openWs");
  const docPath = url.searchParams.get("doc");
  if (ws === null || ws.trim() === "") return { ok: false };
  if (docPath === null || docPath.trim() === "") return { ok: false };

  const rawHash = url.hash.slice(1);
  const section = rawHash === "" ? null : rawHash;

  // An absent/blank marker param is not a parse failure — a plain document
  // deep link is still perfectly valid. It just carries no marker.
  const rawMarker = url.searchParams.get("marker");
  const marker = rawMarker === null || rawMarker.trim() === "" ? null : rawMarker.trim();

  return {
    ok: true,
    value: { ws: ws.trim(), docPath: docPath.trim(), section, ...(marker !== null ? { marker } : {}) },
  };
}

export interface DirDeepLink {
  ws: string;
  dirPath: string;
}

/**
 * Normalize a directory path to the exact form `buildDocTree` gives folder
 * nodes: segments split on `/` with empty ones dropped, so `/a//b/` → `a/b`.
 * Without this the disclosure keys seeded on boot would not match the keys
 * the rendered tree computes, and nothing would expand.
 */
function normalizeDirPath(raw: string): string {
  return raw
    .trim()
    .split("/")
    .filter((segment) => segment !== "")
    .join("/");
}

/**
 * Parse `href` (e.g. `'http://host/?openWs=acme&dir=specs/api'`) into a
 * `DirDeepLink`. Returns `{ ok: false }` — never throws — when `openWs` or
 * `dir` is absent, or when `dir` normalizes to the empty string (`/`, `//`,
 * whitespace — the workspace root, which is always shown anyway).
 *
 * Like `parseDeepLink`, this is structural only: `ws` and `dirPath` are
 * untrusted and MUST be checked against the loaded workspace list.
 */
export function parseDirDeepLink(href: string): { ok: true; value: DirDeepLink } | { ok: false } {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { ok: false };
  }

  const ws = url.searchParams.get("openWs");
  const rawDir = url.searchParams.get("dir");
  if (ws === null || ws.trim() === "") return { ok: false };
  if (rawDir === null) return { ok: false };

  const dirPath = normalizeDirPath(rawDir);
  if (dirPath === "") return { ok: false };

  return { ok: true, value: { ws: ws.trim(), dirPath } };
}

/**
 * Build a shareable directory deep-link href of the form
 * `<base>?openWs=<ws>&dir=<dirPath>`.
 */
export function buildDirDeepLinkHref(base: string, link: DirDeepLink): string {
  const url = new URL(base);
  url.searchParams.set("openWs", link.ws);
  url.searchParams.set("dir", link.dirPath);
  return url.toString();
}

export interface HomeDeepLink {
  ws: string;
}

/**
 * Issue #468: parse a workspace HOME link — `?openWs=<ws>` with neither a
 * `doc` nor a `dir` param — into a `HomeDeepLink`. Before #468 a bare
 * `?openWs=` was a boot-only hint the shell stripped on arrival, so Home had
 * no address at all: it could not be bookmarked, shared, or reloaded in place.
 *
 * Returns `{ ok: false }` — never throws — when `openWs` is absent or blank,
 * or when the href is really one of the other shapes: a `doc` or `dir` param
 * (even a blank one) means the document/directory parsers own it, so exactly
 * one parser claims any given href. The fragment is ignored: a `#section`
 * means nothing on Home.
 *
 * Structural only, like its siblings: `ws` is untrusted and MUST be checked
 * against the loaded workspace list before anything acts on it.
 */
export function parseHomeDeepLink(href: string): { ok: true; value: HomeDeepLink } | { ok: false } {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { ok: false };
  }

  const ws = url.searchParams.get("openWs");
  if (ws === null || ws.trim() === "") return { ok: false };
  if (url.searchParams.has("doc") || url.searchParams.has("dir")) return { ok: false };

  return { ok: true, value: { ws: ws.trim() } };
}

/**
 * Build a workspace Home href of the form `<base>?openWs=<ws>` (issue #468).
 *
 * Only `openWs` survives from the document/directory grammar: `doc`, `dir`
 * and `marker` are removed and the fragment is cleared, because each of them
 * would make the result parse as some OTHER address (a leftover `doc` wins the
 * boot precedence and opens a document). Unrelated params survive.
 */
export function buildHomeDeepLinkHref(base: string, link: HomeDeepLink): string {
  const url = new URL(base);
  url.searchParams.delete("doc");
  url.searchParams.delete("dir");
  url.searchParams.delete("marker");
  url.searchParams.set("openWs", link.ws);
  url.hash = "";
  return url.toString();
}
