// The address bar's mirror of "which document is open" — the pure core behind
// the mobile nav's URL sync (issue #133), extracted here so the desktop shell's
// own sync (issue #313) mints the same addresses by the same rules.
//
// The durable, marker-free document address is `?openWs=<ws>&doc=<docPath>
// [#section]`: the same grammar the desktop parses and the invitation email
// mints. While a document is open the URL carries that address, and while none
// is open the two params come off. That one rule SUBSUMES a boot-time strip: a
// followed deep link keeps its URL because the document it opened is now the
// open one, and an unresolvable one is stripped because no document ever
// opened.
//
// PURE, like the deep-link parsers: no `window`, no history. The caller reads
// the current href, hands it in, and replaceStates the result — defensively,
// because URL sync is a convenience and must never throw the shell.
//
// `?marker=` is never MINTED here — no caller of this builder mints one
// (mobile ignores markers, the explicit non-goal on issue #133; desktop mints
// comment links through the share panel) — but it is not blindly preserved
// either: a marker rides along ONLY while the address it arrived with is the
// address being minted. The moment a DIFFERENT document is open, a leftover
// marker would be stamped into a freshly minted "durable" address it has
// nothing to do with — and sharing that runs the comment-reveal pipeline for
// the wrong marker against the wrong document (`parseDeepLink`: marker wins
// over the fragment). Same rule for `?dir=`, the directory link's param.

import { buildDeepLinkHref, buildHomeDeepLinkHref } from "./deep-link-param";

/**
 * The href the address bar should show for `doc` — the open document, or
 * `null` for none — derived from `currentHref`.
 *
 * - a document → the shared deep-link builder writes `openWs`/`doc` (and the
 *   fragment: `section` when non-null, CLEARED when null — a leftover
 *   `#section` from an earlier document would be part of an address that no
 *   longer means it). One builder, so every surface mints byte-identical links
 *   to the share panel and the invitation email. A `?marker=`/`?dir=` already
 *   in the href survives ONLY when the href already names exactly this
 *   `openWs`+`docPath` — i.e. we are re-minting the address the user arrived
 *   with; against any other document they are stale and come off (see the
 *   header).
 * - `null` → `openWs` and `doc` are removed; every other param and the
 *   fragment survive. The fragment is not a capability, and it is what a user
 *   expects to outlive a copy of the address.
 *
 * IDENTITY, not merely equivalence, when there is nothing to do: with no
 * document and neither param present, `currentHref` comes back as the very
 * same string. A caller compares the result by `===` to skip a redundant
 * `replaceState` (the mobile shell does today), so this is a contract rather
 * than an accident.
 *
 * Total: an href `URL` cannot parse is returned unchanged rather than thrown
 * on, so the caller's defensive wrapper is a second belt, not the only one.
 */
export function addressForDoc(
  currentHref: string,
  doc: { ws: string; docPath: string } | null,
  section: string | null
): string {
  let url: URL;
  try {
    url = new URL(currentHref);
  } catch {
    return currentHref;
  }

  if (doc !== null) {
    // Stale-companion sweep: `marker`/`dir` belong to the address they arrived
    // on. If the current href does not already name exactly this workspace and
    // document, they describe some OTHER address and must not be minted into
    // this one. (`searchParams.get` returns decoded values, so the comparison
    // is against the same bytes `doc` carries — the builder percent-encodes a
    // path's separators, the getter gives them back.)
    if (
      url.searchParams.get("openWs") !== doc.ws ||
      url.searchParams.get("doc") !== doc.docPath
    ) {
      url.searchParams.delete("marker");
      url.searchParams.delete("dir");
    }
    return buildDeepLinkHref(url.toString(), {
      ws: doc.ws,
      docPath: doc.docPath,
      section,
    });
  }

  if (!url.searchParams.has("openWs") && !url.searchParams.has("doc")) return currentHref;
  url.searchParams.delete("openWs");
  url.searchParams.delete("doc");
  return url.toString();
}

/**
 * Issue #468: the href the address bar should show while a workspace's HOME is
 * on screen — `?openWs=<ws>`, derived from `currentHref`. Before #468 Home had
 * no address (the `null` arm of `addressForDoc` took `openWs` off too), so it
 * could not be bookmarked, shared, or reloaded in place.
 *
 * `doc`, `dir`, `marker` and the fragment come off (`buildHomeDeepLinkHref`):
 * each belongs to a document or folder address, not to Home. Every other
 * param survives.
 *
 * Same identity contract as `addressForDoc`: when `currentHref` already IS
 * that Home address, the very same string comes back so the caller's `===`
 * skips a redundant `replaceState`. Total: an unparseable href is returned
 * unchanged.
 */
export function addressForHome(currentHref: string, ws: string): string {
  let next: string;
  try {
    next = buildHomeDeepLinkHref(currentHref, { ws });
  } catch {
    return currentHref;
  }
  // `URL#toString` normalizes (a trailing empty `#`, param encoding), so a
  // byte-different href can still name the same Home; compare structurally
  // before handing back a new string.
  try {
    const cur = new URL(currentHref);
    const nxt = new URL(next);
    if (cur.search === nxt.search && cur.hash === nxt.hash && cur.pathname === nxt.pathname) {
      return currentHref;
    }
  } catch {
    return currentHref;
  }
  return next;
}
