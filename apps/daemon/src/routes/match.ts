/**
 * The route table's matcher (#1407 Phase 3). It reproduces the inline chain's
 * semantics exactly, so it is deliberately literal:
 *
 * - The pathname is compared RAW: no decoding, no trailing-slash or `//`
 *   normalisation. `/v1/cloud/session/` is not `/v1/cloud/session`, as today.
 * - `{name}` matches one non-empty segment (no `/`).
 * - A trailing `{name*}` matches the raw remainder, which may be empty or hold
 *   `/` — the inline `pathname.startsWith(prefix + "/")` test.
 * - Precedence is the entry's explicit `order`, never array position. The
 *   lowest-ordered entry whose path (and query) matches OWNS the request, as
 *   the first matching `if` block did; among the entries declaring that same
 *   path the method picks the handler, and when none declares the method the
 *   owner's declared wrong-method answer stands.
 */
import type { Params, RouteEntry } from "./types.js";

type Piece =
  | { kind: "literal"; text: string }
  | { kind: "param"; name: string }
  | { kind: "rest"; name: string };

const compiled = new WeakMap<RouteEntry, Piece[]>();

function compile(path: string): Piece[] {
  const pieces: Piece[] = [];
  const re = /\{([A-Za-z][A-Za-z0-9]*)(\*)?\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path)) !== null) {
    if (m.index > last) pieces.push({ kind: "literal", text: path.slice(last, m.index) });
    const name = m[1]!;
    if (m[2] === "*") {
      if (re.lastIndex !== path.length) throw new Error(`route pattern ${path}: {${name}*} must be last`);
      pieces.push({ kind: "rest", name });
    } else {
      pieces.push({ kind: "param", name });
    }
    last = re.lastIndex;
  }
  if (last < path.length) pieces.push({ kind: "literal", text: path.slice(last) });
  return pieces;
}

function piecesOf(entry: RouteEntry): Piece[] {
  let pieces = compiled.get(entry);
  if (pieces === undefined) {
    pieces = compile(entry.path);
    compiled.set(entry, pieces);
  }
  return pieces;
}

/** Match a raw pathname against one entry's pattern; `null` when it does not match. */
export function matchPath(entry: RouteEntry, pathname: string): Params | null {
  const params: Record<string, string> = {};
  let at = 0;
  for (const piece of piecesOf(entry)) {
    if (piece.kind === "literal") {
      if (!pathname.startsWith(piece.text, at)) return null;
      at += piece.text.length;
    } else if (piece.kind === "param") {
      const slash = pathname.indexOf("/", at);
      const end = slash === -1 ? pathname.length : slash;
      if (end === at) return null;
      params[piece.name] = pathname.slice(at, end);
      at = end;
    } else {
      params[piece.name] = pathname.slice(at);
      at = pathname.length;
    }
  }
  return at === pathname.length ? params : null;
}

export type RouteMatch =
  | { kind: "handler"; entry: RouteEntry; params: Params }
  | { kind: "wrong-method"; entry: RouteEntry; params: Params }
  | { kind: "none" };

/**
 * Resolve one request against a table already sorted by `order`. Pure: it
 * answers nothing and touches neither the request nor the response.
 */
export function matchRoute(
  table: readonly RouteEntry[],
  method: string | undefined,
  pathname: string,
  query: URLSearchParams,
  /**
   * Issue #1648: which switched entries (`RouteEntry.enabled`) exist on this
   * host. Absent: none of them do — a switched entry is never matched unless
   * its switch is asked and answers yes (fail closed).
   */
  isEnabled: (entry: RouteEntry) => boolean = (entry) => entry.enabled === undefined
): RouteMatch {
  let owner: RouteEntry | undefined;
  let ownerParams: Params | null = null;
  for (const entry of table) {
    if (!isEnabled(entry)) continue;
    const params = matchPath(entry, pathname);
    if (params === null) continue;
    if (entry.query !== undefined && !entry.query(query)) continue;
    owner = entry;
    ownerParams = params;
    break;
  }
  if (owner === undefined || ownerParams === null) return { kind: "none" };
  for (const entry of table) {
    if (!isEnabled(entry)) continue;
    if (entry.path !== owner.path || entry.method !== method) continue;
    if (entry.query !== undefined && !entry.query(query)) continue;
    return { kind: "handler", entry, params: entry === owner ? ownerParams : matchPath(entry, pathname)! };
  }
  return { kind: "wrong-method", entry: owner, params: ownerParams };
}
