// ---------------------------------------------------------------------------
// The shareable document deep link: `<base>?openWs=<ws>&doc=<docPath>#<section>`.
//
// ONE builder, in contracts, because two surfaces mint this URL and they must
// mint the same bytes: the web share panel (the "copy this link" fallback) and
// the server's invitation email (issue #43 — the grant now delivers itself).
// The PARSERS stay in apps/web (`workspaces/deep-link-param.ts`), which is the
// only place a deep link is ever read; the server builds and never parses.
// ---------------------------------------------------------------------------

export interface DeepLink {
  ws: string;
  docPath: string;
  section: string | null;
  /**
   * Optional comment deep link: the id of an annotation to reveal once the
   * document is open (`&marker=<markerId>`).
   *
   * OPTIONAL, not `string | null`, on purpose — the two existing minters
   * (the hosted service's share panel and email outbox) construct a `DeepLink` literal and
   * must keep compiling AND keep emitting byte-identical URLs. The builder
   * therefore only sets the param when this is present, so an unrelated link
   * gains no trailing `&marker=`.
   */
  marker?: string;
}

/**
 * Build a shareable deep-link href of the form
 * `<base>?openWs=<ws>&doc=<docPath>&marker=<markerId>#<section>`, omitting the
 * fragment when `section` is `null` and the `marker` param when `marker` is
 * absent.
 *
 * `URLSearchParams.set` percent-encodes the marker id, so an id carrying `&`
 * or `#` cannot forge a second parameter or a fragment.
 */
/**
 * Build a WORKSPACE-only deep link, `<base>?openWs=<ws>` — the shape the web
 * shell boots as "select this workspace, open nothing" (no `doc`/`dir` param).
 *
 * A separate builder rather than an optional `DeepLink.docPath`: making the
 * path optional would let a DOCUMENT minter forget it and silently emit a
 * workspace link. The two shapes are different intents, so they are different
 * functions — and both still live here, so nothing hand-concatenates a link.
 */
export function buildWorkspaceDeepLinkHref(base: string, ws: string): string {
  const url = new URL(base);
  url.searchParams.set("openWs", ws);
  // A `doc`/`dir`/`marker` left on the base would send the shell down the
  // document (or directory) boot path instead, so the link would not mean what
  // this function is named for. Cleared rather than trusted absent.
  for (const param of ["doc", "dir", "marker"]) url.searchParams.delete(param);
  url.hash = "";
  return url.toString();
}

export function buildDeepLinkHref(base: string, link: DeepLink): string {
  const url = new URL(base);
  url.searchParams.set("openWs", link.ws);
  url.searchParams.set("doc", link.docPath);
  // Only when present: an absent marker must leave the URL byte-identical to
  // what it was before comment deep links existed.
  if (link.marker !== undefined && link.marker !== "") {
    url.searchParams.set("marker", link.marker);
  }
  url.hash = link.section !== null ? link.section : "";
  return url.toString();
}
