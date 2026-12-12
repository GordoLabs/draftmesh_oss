// ---------------------------------------------------------------------------
// Route templating for diagnostics (OBS-001).
//
// A diagnostic record names the ROUTE, never the resource: an identifier tells
// you nothing when reading a log a week later, and a document path is content
// the log is forbidden to hold. Lives in contracts because the daemon writes
// these records and the web app tags its beacons with the same templates
// (OBS-002) — one derivation, so a route can never be logged two ways.
//
// Regex-scrub, not router introspection: the daemon's dispatch is a chain of
// prefix tests with no route table to ask, and a scrubber that TRUNCATES at
// the doc boundary cannot leak a path even if the dispatch grows a shape this
// function has never seen.
// ---------------------------------------------------------------------------

/** Crockford base32, 26 chars — the shape of every ULID the daemon mints. */
const ULID_SEGMENT = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Segments after which NOTHING is kept. Everything past one of these is a
 * caller-supplied document path or an opaque token, so it collapses to a
 * single `*`.
 */
const TRUNCATE_AFTER = new Set(["docs", "assets", "doc-frame", "chat-imports", "profiles"]);

/**
 * Reduce a request pathname to a loggable template.
 *
 * Callers pass a PATHNAME; a query string is dropped rather than templated,
 * because search queries and tokens live there. ULID segments become `{ws}`,
 * the guest token in `/guest/api/<token>/…` becomes `{token}`, and anything
 * after a `docs` / `assets` / `doc-frame` / `chat-imports` / `profiles`
 * segment becomes `*` (an asset path is caller-supplied content exactly like a
 * doc path — issue #73 — and would otherwise land verbatim in every request
 * record; a profile NAME is not content, but one template for the fetch route
 * is what makes it greppable — issue #236).
 */
export function scrubRouteTemplate(pathname: string): string {
  const cut = pathname.search(/[?#]/);
  const path = cut === -1 ? pathname : pathname.slice(0, cut);
  const segments = path.split("/");
  const out: string[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] as string;
    const prev = i > 0 ? (segments[i - 1] as string) : "";

    if (TRUNCATE_AFTER.has(prev)) {
      out.push("*");
      break;
    }
    if (prev === "api" && segments[i - 2] === "guest" && segment !== "") {
      out.push("{token}");
      continue;
    }
    out.push(ULID_SEGMENT.test(segment) ? "{ws}" : segment);
  }

  return out.join("/");
}

/**
 * Absolute unix path tokens, as they appear inside error messages and stack
 * frames: two or more `/`-prefixed segments in a row. Two, not one, so that a
 * route template (`/v1/docs`) written into a message survives as itself…
 * except that it does not — `/v1/docs` IS two segments. Over-redaction is the
 * deliberate trade: a scrubbed route in a message is a cosmetic loss, a
 * document name in a readable log is the leak this exists to prevent.
 *
 * The character class stops at whitespace, quote marks and `:`, which bounds
 * the match to one token and is what leaves a stack frame's `:42:11` intact
 * (a unix path segment does not contain a colon; a source location does).
 * A path containing a SPACE (`/Users/s/quarterly plan.md`) is redacted only up
 * to the space — see redactPaths' note.
 */
const ABSOLUTE_PATH_TOKEN = /(?:\/[^/\s'"`):\]]+){2,}/g;

/**
 * Replace absolute filesystem paths in free text with `<path>` (OBS-003).
 *
 * Applied at WRITE time to the `message`/`stack` of every error record, because
 * OBS-003 makes those records readable over HTTP and MCP: an `ENOENT … open
 * '/Users/dana/board/quarterly-plan.md'` is a document NAME, which the
 * diagnostic log is forbidden to hold however it got there.
 *
 * Stack structure survives — `at readDoc (<path>:42:11)` keeps the function
 * name and the line/column, which is what makes a stack useful — because only
 * the path token is replaced.
 *
 * KNOWN LIMIT: a path containing whitespace is redacted only up to the first
 * space (`'/Users/s/quarterly plan.md'` → `'<path> plan.md'`). Widening the
 * class to swallow spaces would eat the prose around the path in every message
 * that mentions one. The residue is a basename fragment, not a location, and
 * the conservative direction was chosen deliberately.
 */
export function redactPaths(text: string): string {
  return text.replace(ABSOLUTE_PATH_TOKEN, "<path>");
}

/**
 * The workspace id a request targets, or null when it names none.
 *
 * Deliberately positional (`/v1/workspaces/{ws}/…`) rather than "first
 * ULID-shaped segment": agent ids, grant ids and conflict ids are ULIDs too,
 * and filing one of those under `ws` would make the field a liar.
 */
export function workspaceIdFromPath(pathname: string): string | null {
  const prefix = "/v1/workspaces/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const end = rest.indexOf("/");
  const segment = end === -1 ? rest : rest.slice(0, end);
  return ULID_SEGMENT.test(segment) ? segment : null;
}

