// ---------------------------------------------------------------------------
// The referenced-asset allow-list (issue #73 §4, issue #167 D5).
//
// The set of workspace-relative image paths a document's OWNER-AUTHORED prose
// cites. Two doors derive their authority from it:
//
//   - the guest asset resource (apps/server/src/guest/guest-service.ts) — an
//     anonymous link holder may fetch exactly the images the slice they can
//     see references, nothing else in the workspace;
//   - the MCP `read_asset` doc-scoped arm (packages/mcp) — a per-document grant
//     reaches exactly the images that document shows, never "every image in
//     the workspace".
//
// It lives in the ENGINE, not apps/server, because packages/mcp may depend on
// the engine but never on apps/server (AGENT-001: one adapter, both hosts).
// The guest service imports it from here and re-exports the name for its
// existing importers. Behaviour is byte-identical to the pre-move code — the
// two doors must agree on the allow-list, so there is ONE implementation.
// ---------------------------------------------------------------------------

import { isSyncableAssetPath, resolveDocRelativePath } from "@draftmesh/contracts";
import { stripMarkers } from "./strip-markers.js";

/**
 * Anything with a URL scheme ("https:", "data:").
 *
 * Anchored, one unnested quantifier, no alternation — linear by inspection.
 * The scanner below is deliberately regex-free for the same reason.
 */
const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * The set of workspace-relative image paths the given (already projected)
 * content references.
 *
 * THREE PROPERTIES, each of which has been a defect:
 *
 * 1. MARKER ENVELOPES ARE STRIPPED FIRST. The projected slice carries
 *    `<!-- @draftmesh{…} -->` markers, and a comment-capable guest's own text
 *    and self-asserted display name are inside them. Scanning the raw slice
 *    let a guest post "![](/any/image.png)" and self-authorize any image in
 *    the workspace — the allow-list would be derived from bytes the ATTACKER
 *    wrote. Only owner-authored document prose may contribute destinations,
 *    and `stripMarkers` is THE strip rule (shared with the content hasher and
 *    export) — never write a second one here.
 *
 * 2. NO HTML `<img>` EXTRACTION. The guest surface renders through
 *    `ProseMarkdown`, which passes `skipHtml` to react-markdown and drops
 *    every html node — an HTML `<img>` in a shared document is never
 *    displayed, so extracting its `src` could only ever widen the allow-list
 *    beyond what the guest can actually see.
 *
 * 3. LINEAR SCAN, NO REGEX. The previous `!\[[^\]]*\]\(\s*([^)\s]+)` and
 *    `<img …>` patterns backtracked quadratically: a crafted 1 MB document of
 *    "![x" repeated ran for MINUTES, and this function runs per asset request
 *    on the internet-facing single-threaded host. `scanImageTargets` below
 *    touches each character O(1) times.
 *
 * Remote targets are excluded — an `https://` image is fetched by the browser
 * directly and must never widen what this surface serves out of the workspace.
 *
 * Comparison downstream is CASE-SENSITIVE: `isSyncableAssetPath` is
 * case-insensitive on the extension, but the allow-list names real files.
 */
export function referencedAssetPaths(content: string, docPath: string): Set<string> {
  const out = new Set<string>();

  /** Resolve ONE spelling of a destination and admit it if it names an image. */
  const admit = (target: string): void => {
    if (target.length === 0) return;
    // Re-checked per SPELLING, not once on the raw target: "%68ttps%3A%2F%2Fx"
    // decodes to a scheme'd target, and testing only the raw form would let
    // the decoded branch through.
    if (HAS_SCHEME_RE.test(target) || target.startsWith("//")) return;
    // `..` in a DESTINATION is legitimate (`![](../shared/pic.png)`) and is
    // already clamped to the workspace root by the resolver; the request side
    // is where path safety is enforced.
    const resolved = resolveDocRelativePath(docPath, target);
    if (resolved !== "" && isSyncableAssetPath(resolved)) out.add(resolved);
  };

  const add = (rawTarget: string): void => {
    let target = rawTarget.trim();
    if (target.length === 0) return;
    // Fragment only; a query string on a workspace file is part of the name
    // as far as this surface is concerned and simply won't match.
    const hash = target.indexOf("#");
    if (hash !== -1) target = target.slice(0, hash);
    if (target.length === 0) return;

    // BOTH spellings, per the shared percent-encoding rule: a markdown target
    // may be percent-encoded ("a%20b.png" names the file "a b.png"), and the
    // CLIENT decodes the src before resolving it. Admitting both the raw
    // resolution and the decoded one is what guarantees the two sides meet
    // whichever spelling the author used.
    admit(target);
    let decoded: string;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      // Malformed escape: the raw string IS the name. Same try/catch rule the
      // client applies, so the two sides agree on this case too.
      decoded = target;
    }
    if (decoded !== target) admit(decoded);
  };

  // Owner prose only — see property 1 above.
  scanImageTargets(stripMarkers(content), add);

  return out;
}

/**
 * Emit the destination of every markdown image (`![alt](target)`) in `source`,
 * in ONE forward pass.
 *
 * Handles the plain form, the angle-bracket form `![a](<my file.png>)` (which
 * the old regex silently dropped), and the ` "title"` suffix — a plain
 * destination ends at the first whitespace or `)`, so a title is discarded by
 * construction.
 *
 * LINEARITY IS THE POINT. Three cursors only ever move forward:
 *
 *   - `![` is found with `indexOf` from a monotonically increasing `i`;
 *   - the closing `]` comes from `closeAtOrAfter`, which MEMOIZES (see below);
 *   - a destination scan stops at `)`/whitespace/EOF and `i` jumps past it.
 *
 * Without the memo this would be quadratic on the very input that made the old
 * regex pathological: `"![x".repeat(350_000) + "]"` would run one full
 * `indexOf("]")` sweep per `![`.
 */
function scanImageTargets(source: string, onTarget: (target: string) => void): void {
  const n = source.length;

  // `-2` = "not yet searched"; `-1` = "no `]` exists at or after `searchFrom`",
  // which is terminal because queries only ever move forward. DO NOT
  // initialize this to -1: that reads as "none exists", short-circuits every
  // lookup, and silently empties the allow-list.
  let cachedClose = -2;
  let searchFrom = 0;

  /** Index of the first `]` at or after `p`, or -1. Amortized O(1). */
  const closeAtOrAfter = (p: number): number => {
    if (cachedClose === -1) return -1;
    if (cachedClose >= p) return cachedClose;
    const idx = source.indexOf("]", Math.max(p, searchFrom));
    cachedClose = idx;
    searchFrom = idx === -1 ? n : idx + 1;
    return idx;
  };

  let i = 0;
  while (i < n) {
    const bang = source.indexOf("![", i);
    if (bang === -1) return;
    // Advance PAST the "![" even when this candidate fails, so a nested
    // "![a![b](x.png)" still gets its inner attempt — the old regex retried
    // from every start position and this preserves that reach.
    i = bang + 2;

    const close = closeAtOrAfter(i);
    if (close === -1) return; // no `]` anywhere ahead: nothing can match.
    if (source[close + 1] !== "(") continue;

    let p = close + 2;
    while (p < n) {
      const ch = source[p]!;
      if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") break;
      p++;
    }

    if (source[p] === "<") {
      const gt = source.indexOf(">", p + 1);
      // No `>` ahead means no angle destination can ever close, here or later.
      if (gt === -1) return;
      onTarget(source.slice(p + 1, gt));
      i = gt + 1;
      continue;
    }

    let q = p;
    while (q < n) {
      const ch = source[q]!;
      if (ch === ")" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
      q++;
    }
    if (q > p) onTarget(source.slice(p, q));
    i = q;
  }
}
