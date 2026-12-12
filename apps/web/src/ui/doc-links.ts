// doc-links.ts — pure helpers for classifying and resolving document links.
//
// Used by DmLink (markdown-view.tsx) to intercept react-markdown anchor renders
// and by document-view.tsx / connection-screens.tsx for the navigation stack.
//
// NO browser/DOM/React dependencies — safe to import in tests without jsdom.

import { isListableDocPath, resolveDocRelativePath } from "@draftmesh/contracts";
import { parseDeepLink } from "../workspaces/deep-link-param";

// ---------------------------------------------------------------------------
// URL-scheme detection
// ---------------------------------------------------------------------------

/**
 * Returns true when `s` has a URL scheme (e.g. "https:", "mailto:") or is
 * protocol-relative ("//cdn/path"). Mirrors the daemon's hasUrlScheme intent
 * (apps/daemon/src/docs/rename.ts).
 */
export function hasUrlScheme(s: string): boolean {
  // Protocol-relative URLs start with "//".
  if (s.startsWith("//")) return true;
  // A URL scheme is [a-zA-Z][a-zA-Z0-9+.-]* followed by ":".
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
}

// ---------------------------------------------------------------------------
// Link classification
// ---------------------------------------------------------------------------

export type ClassifiedHref =
  | { kind: "external" }
  | { kind: "internal"; path: string; fragment?: string }
  /** Issue #883 (G5): a full DraftMesh deep link to THIS origin
   *  (`<origin>/?openWs=…&doc=…`). `ws`/`path` are untrusted structural output
   *  (see `parseDeepLink`) — the caller decides whether to navigate in-app. */
  | { kind: "internal-deeplink"; ws: string; path: string; fragment?: string }
  | { kind: "other" };

/** The page origin, or null outside a browser (this module stays DOM-free). */
function currentOrigin(): string | null {
  const loc = (globalThis as { location?: { origin?: unknown } }).location;
  return typeof loc?.origin === "string" && loc.origin !== "null" ? loc.origin : null;
}

/** Percent-decode once; a malformed escape (`100%.md`) is a literal `%`. */
function decodeOnce(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Classifies an href string as external, internal (a listable document path),
 * a same-origin deep link, or other.
 *
 * Rules:
 *   - Empty → "other"
 *   - Starts with "#" (pure fragment / in-page anchor) → "other"
 *   - An absolute http(s) URL whose origin equals `origin` (default: the
 *     page's own) and that `parseDeepLink` accepts → "internal-deeplink"
 *     (issue #883 G5 — checked BEFORE the external rule).
 *   - Has a URL scheme → "external"
 *   - Otherwise: strip optional ` "title"` suffix, split off `#fragment`,
 *     percent-decode the path part once (issue #883 G4). If it passes
 *     `isListableDocPath` (`.md`, `.markdown`, `.html`, `.json`, …) →
 *     "internal" with that DECODED path (still relative/unresolved) and
 *     optional fragment. Else → "other".
 */
export function classifyHref(href: string, origin: string | null = currentOrigin()): ClassifiedHref {
  const trimmed = href.trim();
  if (trimmed === "") return { kind: "other" };
  if (trimmed.startsWith("#")) return { kind: "other" };
  if (origin !== null && /^https?:\/\//i.test(trimmed)) {
    const deep = sameOriginDeepLink(trimmed, origin);
    if (deep !== null) return deep;
  }
  if (hasUrlScheme(trimmed)) return { kind: "external" };

  // Strip optional trailing `"title"` suffix (Markdown link title in href).
  // The suffix is a space then a quoted string at the end.
  const withoutTitle = trimmed.replace(/\s+"[^"]*"$/, "");

  // Split off fragment.
  const hashIdx = withoutTitle.indexOf("#");
  const pathPart = decodeOnce(hashIdx === -1 ? withoutTitle : withoutTitle.slice(0, hashIdx));
  const fragment = hashIdx === -1 ? undefined : withoutTitle.slice(hashIdx + 1);

  // Internal link: the path names a listable document (issue #883 G4 —
  // previously `.md` only, so `.markdown`/`.html`/`.json` links left the app).
  if (pathPart !== "" && isListableDocPath(pathPart)) {
    return { kind: "internal", path: pathPart, fragment: fragment || undefined };
  }

  return { kind: "other" };
}

function sameOriginDeepLink(href: string, origin: string): ClassifiedHref | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const parsed = parseDeepLink(href);
  if (!parsed.ok) return null;
  const { ws, docPath, section } = parsed.value;
  return section !== null
    ? { kind: "internal-deeplink", ws, path: docPath, fragment: section }
    : { kind: "internal-deeplink", ws, path: docPath };
}

// ---------------------------------------------------------------------------
// Image src classification (issue #73 — image assets on the sync wire)
// ---------------------------------------------------------------------------

/**
 * How a markdown image's `src` must be rendered.
 *
 *   - "passthrough" — emit a plain `<img src>` exactly as authored. Covers
 *     absolute URLs (`https://…`, `data:…`), protocol-relative (`//cdn/…`),
 *     ROOT-ABSOLUTE same-origin paths (`/help/foo.png` — the in-app help
 *     topics ship their screenshots this way and must keep working), and the
 *     empty src.
 *   - "asset" — a document-relative workspace path (`shots/foo.png`,
 *     `../img/a.png`). Resolved against the current doc and fetched through
 *     the AssetFetcher; NEVER emitted as a bare relative `<img src>`, which
 *     would fire a same-origin request against the SPA route and 404.
 *
 * Deliberately NOT gated on `isSyncableAssetPath`: a relative `.bmp`/`.avif`
 * reference is still a workspace-relative target, and the fetcher's own
 * failure path (alt text) is the honest answer for one the host won't serve.
 * (`.svg` used to be the example here; since issue #168 the host DOES serve
 * it, sandboxed — the reasoning is unchanged, only the counterexample.)
 */
export type ClassifiedImageSrc = { kind: "passthrough" } | { kind: "asset"; relPath: string };

/**
 * The raster `data:` image types a surface may render straight from authored
 * document text. `data:image/svg+xml` is deliberately NOT in the set: issue
 * #168 widened the WORKSPACE ASSET class to `.svg`, but those are fetched
 * through the AssetFetcher and served by doors that sandbox the response,
 * whereas an inline `data:` URI reaches the renderer with no door in front of
 * it.
 *
 * Lives here, next to `classifyImageSrc`, so `markdown-view.tsx`'s
 * `dmUrlTransform` (the react-markdown surfaces) and `pm-image.ts`'s NodeView
 * (the ProseMirror surface, which builds DOM directly and so has no
 * `urlTransform` in front of it) enforce ONE rule. A second copy is how one
 * surface silently ends up more permissive than the others.
 */
export const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif);/i;

export function classifyImageSrc(src: string): ClassifiedImageSrc {
  const trimmed = src.trim();
  if (trimmed === "") return { kind: "passthrough" };
  // Covers "//host/x" too (protocol-relative), which hasUrlScheme also matches.
  if (trimmed.startsWith("/")) return { kind: "passthrough" };
  if (hasUrlScheme(trimmed)) return { kind: "passthrough" };
  return { kind: "asset", relPath: trimmed };
}

/**
 * Fetches one workspace asset by its workspace-relative POSIX path.
 * Resolves `null` on ANY failure (transport, non-2xx, decode) — a missing
 * image degrades to alt text, it never throws into a render.
 */
export type AssetFetcher = (workspaceRelativePath: string) => Promise<Blob | null>;

// ---------------------------------------------------------------------------
// Path resolution (pure POSIX — no node:path import; browser-safe)
// ---------------------------------------------------------------------------

/**
 * Resolves `relPath` against the directory of `currentDocPath`, producing a
 * normalized workspace-relative POSIX path (no leading slash).
 *
 * The implementation lives in @draftmesh/contracts (`resolveDocRelativePath`)
 * so the guest service's referenced-asset allow-list resolves relative
 * markdown targets identically to the renderer. Protocol-relative "//host"
 * hrefs are classified as external upstream and never reach here.
 */
export function resolveDocPath(currentDocPath: string, relPath: string): string {
  return resolveDocRelativePath(currentDocPath, relPath);
}

/**
 * Percent-decode a document-relative image target before it is resolved
 * (issue #73).
 *
 * A markdown image target is a URI, so a file whose real name contains a
 * space (or any other character markdown cannot carry literally) is written
 * `![](a%20b.png)` — and `a%20b.png` NAMES THE FILE `a b.png`. Every consumer
 * downstream deals in real workspace paths: `resolveDocPath` normalizes path
 * segments, the fetcher percent-encodes each segment again for the request
 * URL, and the daemon looks the decoded name up on disk. Resolving the
 * undecoded target would ask for a file literally called `a%20b.png` and
 * always 404 into alt text.
 *
 * The same decode, with the same try/catch rule, is applied by the guest
 * server when it builds its referenced-asset allow-list
 * (`referencedAssetPaths`, packages/engine/src/docs/referenced-assets.ts) — the two
 * sides MUST meet in the decoded shape or a guest link serves nothing.
 *
 * A malformed escape (`100%.png`, `%zz`) makes `decodeURIComponent` throw;
 * the raw string is then the honest target — that is a filename with a
 * literal `%` in it, not an encoding.
 *
 * CLASSIFY FIRST, DECODE SECOND — every caller must keep that order, and not
 * only to avoid decoding twice:
 *
 *  - Correctness: `block-render.ts` stamps the RAW target into
 *    `data-dm-asset-src` for a hydration pass to classify again, so a decode folded into `classifyImageSrc` would run on
 *    both passes and turn `a%2520b.png` (a file named `a%20b.png`) into
 *    `a b.png`.
 *  - Safety: `hasUrlScheme` matches a literal `scheme:`, and `%` is not in the
 *    scheme charset — so `https%3A//evil.example/x.png` classifies as an ASSET
 *    today. Decoding before classifying would turn it into a `passthrough`
 *    and render a live remote `<img src>` out of a workspace document. In this
 *    order it stays on the asset branch, resolves to a workspace-relative
 *    path, misses, and degrades to alt text.
 */
export function decodeAssetTarget(relPath: string): string {
  try {
    return decodeURIComponent(relPath);
  } catch {
    return relPath;
  }
}

// ---------------------------------------------------------------------------
// Combined helper for link components
// ---------------------------------------------------------------------------

/**
 * Combines classifyHref + resolveDocPath for use in DmLink.
 * Returns `{ path, fragment }` for internal links (path is resolved and
 * normalized), or `null` for external / other links.
 */
export function parseInternalTarget(
  currentDocPath: string,
  href: string
): { path: string; fragment?: string } | null {
  const classified = classifyHref(href);
  if (classified.kind !== "internal") return null;
  const resolved = resolveDocPath(currentDocPath, classified.path);
  return { path: resolved, fragment: classified.fragment };
}

/**
 * Issue #883: the href an autodetected document reference renders with, once
 * the resolver has named its listed workspace path. ROOT-relative (`/a/b.md`)
 * so `classifyHref` → `resolveDocPath` lands on exactly that path from any
 * document, and each segment percent-encoded because `classifyHref` decodes
 * once — a filename carrying `#`, `%` or a space must survive the round trip.
 */
export function docRefHref(resolvedPath: string, fragment?: string): string {
  const encoded = resolvedPath.split("/").map(encodeURIComponent).join("/");
  return fragment !== undefined && fragment !== "" ? `/${encoded}#${fragment}` : `/${encoded}`;
}

// ---------------------------------------------------------------------------
// Navigation stack — pure reducer helpers
// ---------------------------------------------------------------------------

export type NavEntry = { ws: string; path: string };

/**
 * Reduces the nav stack on a "tree open" action (fresh root).
 * Replaces the stack with a single entry.
 */
export function navOpen(entry: NavEntry): NavEntry[] {
  return [entry];
}

/**
 * Reduces the nav stack on a "link navigate" action (push onto stack).
 * Returns the same stack unchanged if the top entry equals the target
 * (same ws + path — no-op navigation).
 */
export function navPush(stack: NavEntry[], entry: NavEntry): NavEntry[] {
  const top = stack[stack.length - 1];
  if (top !== undefined && top.ws === entry.ws && top.path === entry.path) {
    return stack; // no-op: already at this doc
  }
  return [...stack, entry];
}

/**
 * Reduces the nav stack on a "back" action (pop the top entry).
 * Returns the same stack when there is only one (or zero) entries (can't go back).
 */
export function navBack(stack: NavEntry[]): NavEntry[] {
  if (stack.length <= 1) return stack;
  return stack.slice(0, stack.length - 1);
}

/**
 * Returns true when the stack has at least two entries (a back-target exists).
 */
export function navCanGoBack(stack: NavEntry[]): boolean {
  return stack.length > 1;
}
