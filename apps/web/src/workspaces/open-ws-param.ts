/**
 * Helpers for reading and removing the `openWs` query parameter.
 *
 * SECURITY NOTE: `openWs` is untrusted URL input. These helpers return the
 * raw non-empty string (or null) without validating format or membership.
 * Callers MUST check the returned value against the loaded workspace list
 * before acting on it — never use the raw value to drive navigation directly.
 *
 * Both functions are pure and side-effect-free (no window access).
 */

/**
 * Parse `search` (e.g. `'?openWs=W1'`) and return the trimmed `openWs`
 * value, or `null` when the param is absent, empty, or whitespace-only.
 *
 * The value is returned as-is (trimmed) without format or membership
 * validation — that happens at the call site against the loaded workspace list.
 */
export function readOpenWsParam(search: string): string | null {
  const params = new URLSearchParams(search);
  const raw = params.get("openWs");
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Return `href` with the `openWs` query parameter removed.
 *
 * Other query parameters, the hash, and the path are preserved unchanged.
 * If `openWs` is not present in `href`, returns `href` unchanged.
 *
 * Suitable for use as the `url` argument to `history.replaceState`.
 */
export function stripOpenWsParam(href: string): string {
  const url = new URL(href);
  if (!url.searchParams.has("openWs")) return href;
  url.searchParams.delete("openWs");
  return url.toString();
}
