// Shared path-safety invariant for every door that accepts a document path.
//
// The doc routes, the MCP tools, the guest surface and the CLI must reject
// the exact same set of unsafe paths — a path accepted by one door and
// rejected by another is either a document nobody can reach again or a
// workspace-escape/hook-execution primitive (a door accepts something it
// shouldn't). Defining the check once here means the doors cannot drift.

import { validateGoogleReferenceForSave } from "./gref.js";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * NTFS ignores trailing dots and spaces when resolving a name (`"foo. "` and
 * `"foo"` name the same file), so a segment must be normalized this way
 * before it can be compared against a reserved name — otherwise
 * `".git. "` would slip past a naive `=== ".git"` check on a Windows-hosted
 * daemon filesystem while still resolving to the real `.git` directory.
 */
function stripTrailingDotsAndSpaces(segment: string): string {
  return segment.replace(/[. ]+$/, "");
}

/**
 * The code points HFS+ ignores when it compares names (zero-width joiners,
 * directional marks and overrides, the BOM): git's `is_hfs_dotgit` and
 * git tree readers drop them before matching `.git`. Compared by
 * code unit rather than a regex so the set is visible in source.
 */
function isHfsIgnorable(code: number): boolean {
  return (
    (code >= 0x200c && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x206a && code <= 0x206f) ||
    code === 0xfeff
  );
}

/** A segment with every HFS-ignorable code point removed (issue #1494). */
function stripHfsIgnorables(segment: string): string {
  let out = "";
  for (let i = 0; i < segment.length; i++) {
    if (!isHfsIgnorable(segment.charCodeAt(i))) out += segment[i];
  }
  return out;
}

/** git's NTFS 8.3 short names for `.git` (`git~1` … `git~9`), with or without the dot. */
const GIT_SHORT_NAME_RE = /^\.?git~[1-9]$/;

/**
 * True for one file or folder NAME that git treats as `.git`, `.` or `..`
 * (issue #1494): after removing HFS-ignorable code points, lowercasing and
 * dropping NTFS-ignored trailing dots and spaces, in that order — the exact
 * rule a git tree reader applies when it READS a tree. A tree holding such a
 * name cannot be read again (`UnsafeFilepathError`), and git itself treats
 * it as the repository's own directory on HFS+ or NTFS, so no door stores it.
 */
function isGitReservedName(segment: string): boolean {
  const clean = stripHfsIgnorables(segment);
  if (clean === "." || clean === "..") return true;
  const normalized = stripTrailingDotsAndSpaces(clean.toLowerCase());
  return normalized === ".git" || GIT_SHORT_NAME_RE.test(normalized);
}

/**
 * True for a path that is safe to write into the git tracking ref.
 *
 * A path is rejected (and only rejected) for one of these reasons:
 *
 *  - **Empty.** An empty path is never a meaningful file.
 *  - **Traversal / separator-collapse.** Any segment (splitting on BOTH "/"
 *    and "\" — see below) that is "", "." or ".." — these are how a path
 *    escapes its intended directory (`../../etc/passwd`) or hides a
 *    traversal segment behind separator repetition (`a//../b`).
 *  - **Absolute-path escape.** A leading "/" or "\", a Windows drive letter
 *    ("C:...") or a UNC share ("//host/share", "\\host\share") — these all
 *    let a path point outside the workspace root entirely, bypassing
 *    traversal checks altogether.
 *  - **Git-dir injection.** Any segment, file or folder, that git reads as
 *    `.git`, `.` or `..` (`isGitReservedName`, issue #1494): after removing
 *    HFS-ignorable code points, lowercasing and stripping NTFS-ignored
 *    trailing dots/spaces it equals ".git" or an NTFS 8.3 short-name alias
 *    (`git~1` … `git~9`, `.git~N`). Writing into `.git` (under any of these
 *    spellings) lets a hostile payload overwrite hooks, config, or refs and
 *    achieve code execution or repository corruption, and a git tree reader
 *    refuses to read any tree that holds one.
 *
 * Backslash is treated as a path separator ONLY for the traversal/git-dir
 * checks above, because a daemon filesystem hosted on Windows treats it as
 * one even though POSIX does not. A path that merely *contains* a backslash
 * but splits into no dangerous segment (e.g. a POSIX-legal filename like
 * "notes\draft.md") is accepted as-is — this function does not reject on
 * backslash presence alone.
 */
export function isSafeRelativePath(path: string): boolean {
  if (!isSafeStoredPath(path)) return false;
  // "." and ".." (with or without invisible code points) are reserved names too.
  return !path.split(/[/\\]/).some(isGitReservedName);
}

/**
 * True for a path a door may LOOK UP in what a workspace already holds: read,
 * read a version, list history, delete, or rename FROM (issue #1494). It is
 * `isSafeRelativePath` as it stood before #1494 widened the git-dir rule:
 * empty, NUL, absolute and traversal paths are refused exactly as there, and
 * so are the plain `.git` / `git~1` spellings no door ever stored.
 *
 * What it admits beyond `isSafeRelativePath` is only a name git reads as
 * `.git`, `.` or `..` behind an HFS-ignorable code point (`ZWNJ.git`,
 * `BOM..`) or as another NTFS short name (`git~2`, `.git~1`). The version
 * store accepted those until #1494, so a workspace can hold one; refusing it
 * here would list a document no door could open, move or delete. Such a name
 * is not traversal on the hosted store, which keys documents by their path
 * string and never resolves one on a filesystem. Like a dot-path stored
 * before #1074 it stays readable, renamable away and deletable, never
 * changeable: every write door still refuses it (`isSafeRelativePath`,
 * `isRefusedSyncLocation`), and an export skips it as an import would.
 */
export function isSafeStoredPath(path: string): boolean {
  if (path.length === 0) return false;
  if (path.includes("\0")) return false;

  // Absolute-path escape: leading separator (either flavor), a drive letter
  // (e.g. "C:foo", "C:\foo"), or a UNC share (leading "//" or "\\" already
  // caught by the leading-separator check above).
  if (path.startsWith("/") || path.startsWith("\\")) return false;
  if (WINDOWS_DRIVE_RE.test(path)) return false;

  for (const segment of path.split(/[/\\]/)) {
    if (segment === "" || segment === "." || segment === "..") return false;
    const normalized = stripTrailingDotsAndSpaces(segment).toLowerCase();
    if (normalized === ".git" || normalized === "git~1") return false;
  }

  return true;
}

/**
 * A URL document tail with each run of interior "/" collapsed to one
 * (issue #1656): `notes//plan.md/history` → `notes/plan.md/history`. A run
 * counts as interior only with a non-"/" character on both sides, so a
 * leading separator (an absolute or UNC spelling) and a trailing one keep
 * their current answers. Apply it to the RAW (still percent-encoded) tail
 * before splitting it into segments, so every route that parses a document
 * path from the URL — the read, a version read, history and every other
 * sub-route — sees the one spelling the stored path has. An encoded `%2F`
 * is not a separator here and is left alone; backslashes are not touched.
 * It never admits what `isSafeStoredPath` refuses: dropping an empty
 * segment cannot form a `.` or `..` segment, and those still refuse.
 */
export function collapseInteriorSeparators(tail: string): string {
  return tail.replace(/(?<=[^/])\/{2,}(?=[^/])/g, "/");
}

/**
 * NTFS 8.3 short-name shape (`CLAUDE~1`, `VSCODE~1`): on a Windows host with
 * short names enabled, a FOLDER segment of this shape resolves to whatever
 * long-named sibling owns the alias — typically an existing dot-folder — so
 * it is refused with the dot segments it can stand in for (git's `git~1`
 * rule, generalized). Folder segments only: ordinary file names like
 * `report~1.md` keep syncing, and a file alias of a harness config cannot
 * carry its extension (`.mcp.json` shortens to `MCP~1.JSO`, outside every
 * wire extension).
 */
const SHORT_NAME_ALIAS_RE = /^[^.~]{1,6}~[0-9]+(\.[^.]{0,3})?$/;

/** A path's segments, split on "/" and "\" (a Windows host treats both as separators). */
function pathSegments(path: string): string[] {
  return path.split(/[/\\]/);
}

/**
 * True for a path at a location no door stores (issue #1074): any segment — split on "/" and "\", HFS-ignorable code points
 * removed (issue #1494) and NTFS-ignored trailing dots and spaces stripped —
 * that is dot-prefixed (or nothing but dots and spaces), a folder segment
 * with the NTFS 8.3 short-name shape, or a file or folder git reads as
 * `.git` (`isGitReservedName`, so this agrees with `isSafeRelativePath`).
 *
 * Dot-prefixed files and folders are where agent harnesses and editors keep
 * configuration that runs code (`.claude/settings.json` hooks, `.mcp.json`,
 * `.vscode/tasks.json`, `.devcontainer/`, `.obsidian/plugins/`). Stored, a
 * document write by any collaborator or write-capable agent becomes code
 * execution on the machine of anyone who exports the workspace. The rule names no tool on purpose:
 * a list of tools is out of date the day the next one ships. DraftMesh itself
 * writes no dot-path into a workspace, so nothing legitimate is lost.
 *
 * This is a LOCATION rule, orthogonal to the content-class predicates below;
 * every write door applies it alongside them. A dot-path stored before the
 * rule stays readable and deletable, never changeable.
 */
export function isRefusedSyncLocation(path: string): boolean {
  const segments = pathSegments(path);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (isGitReservedName(segment)) return true;
    // An invisible prefix does not make ".claude" ordinary: HFS+ drops it.
    const normalized = stripTrailingDotsAndSpaces(stripHfsIgnorables(segment));
    // A segment of only dots and spaces ("...", " ") names nothing on NTFS.
    if (normalized === "" || normalized.startsWith(".")) return true;
    if (i < segments.length - 1 && SHORT_NAME_ALIAS_RE.test(normalized)) return true;
  }
  return false;
}

/** The reason every door gives for a refused location. */
export const REFUSED_LOCATION_REASON =
  "files and folders whose name starts with a dot can't be stored in a workspace";

/**
 * Issue #1243: the reason every save door gives for a path holding "\".
 * `isSafeRelativePath` admits one as a POSIX filename character, but no door
 * can keep it: a local capture reads it as a separator and never versions
 * the file, and a Windows computer stores it as a folder. So a door refuses
 * it as written, before anything touches disk.
 */
export const BACKSLASH_PATH_REASON = 'use "/" between folders; a file or folder name can\'t contain "\\"';

/** Why `path` cannot be written as spelled because it holds "\" (#1243), or null. */
export function backslashPathReason(path: string): string | null {
  return path.includes("\\") ? BACKSLASH_PATH_REASON : null;
}

/**
 * Windows device names, refused as a segment's stem in any case and with any
 * extension (`con.md`, `COM1.txt.md`): Win32 opens the device instead of the
 * file. The superscript-digit forms are devices too, and so are the console
 * names `CONIN$` / `CONOUT$` (Windows 10 and later).
 */
const WINDOWS_DEVICE_STEM_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/;

/** Why one new file or folder NAME cannot be stored as written, or null. */
function refusedNameReason(segment: string): string | null {
  if (segment.includes(":")) return 'a file or folder name cannot contain ":"';
  if (/[. ]$/.test(segment)) return "a file or folder name cannot end with a dot or a space";
  const stem = stripTrailingDotsAndSpaces(segment.split(".")[0] ?? "").toLowerCase();
  if (WINDOWS_DEVICE_STEM_RE.test(stem)) return `"${stem.toUpperCase()}" is a reserved device name on Windows`;
  return null;
}

/**
 * Simple case folding as NTFS and APFS apply it: each character upper-cased
 * where that keeps it one character (so `ı` and `I` meet, while `ß` is not
 * expanded to `SS`), then lower-cased.
 */
function foldCase(value: string): string {
  let out = "";
  for (const ch of value) {
    const upper = ch.toUpperCase();
    out += (upper.length === ch.length ? upper : ch).toLowerCase();
  }
  return out;
}

/**
 * The key two spellings share when a case-insensitive, normalization-
 * insensitive filesystem (default macOS APFS, Windows NTFS) would store them
 * as ONE file: NFC, separators unified, simple case folding, NFC again.
 */
export function pathFoldKey(path: string): string {
  return foldCase(path.normalize("NFC").replace(/\\/g, "/")).normalize("NFC");
}

/** The path and each of its ancestor folders, shortest first (either separator). */
function pathAndAncestors(path: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < path.length; i++) {
    if (path[i] === "/" || path[i] === "\\") out.push(path.slice(0, i));
  }
  out.push(path);
  return out;
}

/** What a workspace holds at a path: a file, a folder of files, or nothing. */
export type PathKind = "file" | "folder" | "absent";

/** `kindOf` over a list of the workspace's FILE paths (a tip's names). */
export function pathKindsIn(files: Iterable<string>): (path: string) => PathKind {
  const fileSet = new Set<string>();
  const folders = new Set<string>();
  for (const file of files) {
    fileSet.add(file);
    for (const prefix of pathAndAncestors(file).slice(0, -1)) folders.add(prefix);
  }
  return (path) => (fileSet.has(path) ? "file" : folders.has(path) ? "folder" : "absent");
}

/**
 * Why `path` cannot be created as a file, or null (issue #1152): one of its
 * folders is already a FILE (`a.md/child.md` beside the file `a.md`), or it is
 * itself a folder that holds files. No filesystem or git tree stores either,
 * so the write is a request to fix, never a server failure to retry. Both
 * save doors run it: the cloud over its tip (`pathKindsIn`), the local daemon
 * over the working tree.
 */
export function fileFolderCollisionReason(path: string, kindOf: (prefix: string) => PathKind): string | null {
  const prefixes = pathAndAncestors(path);
  for (const prefix of prefixes.slice(0, -1)) {
    const kind = kindOf(prefix);
    if (kind === "file") return `"${prefix}" is a file, so it can't contain "${path.slice(prefix.length + 1)}"`;
    if (kind === "absent") return null;
  }
  return kindOf(path) === "folder" ? `"${path}" is a folder, so a file can't take its name` : null;
}

/**
 * The paths in `added` the workspace may not CREATE, each with why (issue
 * #1074 D5); empty when all may. `existing` is what the workspace already
 * holds (the server's tip, or a client's view of it), after any deletes in
 * the same write. `added` should hold only paths not in `existing`.
 *
 * A path is refused when:
 *  - it is at a refused location (`isRefusedSyncLocation`);
 *  - a file or folder name it would CREATE contains ":", ends in a dot or a
 *    space, or has a Windows device stem — a name `existing` already holds is
 *    grandfathered, so a folder stored before the rule keeps taking files;
 *  - it, or a folder it would create, has the fold key (`pathFoldKey`) of a
 *    different spelling in `existing` or in an earlier admitted `added` path
 *    (`Readme.md` beside `README.md`, `Docs/a.md` beside `docs/b.md`). Two
 *    spellings `existing` already holds side by side stay grandfathered, and
 *    a path under either one as written is admitted.
 *
 * Each rule is a name some member's filesystem cannot store as itself: their
 * daemon fails the write or lands it on another file. The same function runs
 * on the client (which keeps a refused path local-only rather than letting it
 * stall every push) and on the server (the backstop), so the two agree.
 */
export function refusedNewPaths(added: Iterable<string>, existing: Iterable<string>): Map<string, string> {
  const spellings = new Map<string, Set<string>>();
  const record = (prefix: string): void => {
    const key = pathFoldKey(prefix);
    const set = spellings.get(key);
    if (set === undefined) spellings.set(key, new Set([prefix]));
    else set.add(prefix);
  };
  for (const path of existing) {
    for (const prefix of pathAndAncestors(path)) record(prefix);
  }
  const refused = new Map<string, string>();
  for (const path of added) {
    const reason = refusedNewPathReason(path, spellings);
    if (reason !== null) {
      refused.set(path, reason);
      continue;
    }
    for (const prefix of pathAndAncestors(path)) record(prefix);
  }
  return refused;
}

function refusedNewPathReason(path: string, spellings: ReadonlyMap<string, ReadonlySet<string>>): string | null {
  if (isRefusedSyncLocation(path)) return REFUSED_LOCATION_REASON;
  for (const prefix of pathAndAncestors(path)) {
    const known = spellings.get(pathFoldKey(prefix));
    if (known?.has(prefix) === true) continue; // already stored as written
    if (known !== undefined) {
      const [other] = known;
      return `"${prefix}" differs only in case or accents from "${other}"`;
    }
    const segments = pathSegments(prefix);
    const reason = refusedNameReason(segments[segments.length - 1]!);
    if (reason !== null) return reason;
  }
  return null;
}

const MAX_SANITIZED_LENGTH = 200;

/**
 * Strips control characters (log-injection / terminal-corruption hardening)
 * and caps length so an attacker-controlled string — an offending path
 * echoed into a rejection error, a server response fragment, etc. — can't
 * inject fake log lines or blow up a log line's size. Shared here so every
 * package that logs an attacker-controllable string sanitizes it the same
 * way.
 */
export function sanitizeForLog(value: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = value.replace(/[\x00-\x1F\x7F]+/g, " ").trim();
  return stripped.length > MAX_SANITIZED_LENGTH
    ? `${stripped.slice(0, MAX_SANITIZED_LENGTH)}…`
    : stripped;
}

/**
 * TEXT-document predicate (ADR-013, amended for HTML doc support, JSON data
 * docs, Google reference docs, and script source): a path whose registered
 * format descriptor is a text document. The current exact extension set is
 * {`.md`, `.html`, `.json`, `.gdoc`, `.gsheet`, `.gslides`, `.py`, `.sh`, `.css`, `.js`}.
 * It answers "is this a registered TEXT document", not "can this be stored":
 * binary rows (`.docx` &c.) are stored documents too (`isKnownDocPath`), but
 * a binary row admitted HERE would be treated as a text document at every
 * text-vs-binary branch (string content, marker parsing), the exact mangling
 * class #41 closed — hence the `encoding === "text"` clause (issue #140).
 * Used by the doc surfaces (listing, sharing, grants, doc reads).
 *
 * `.htm`, `.markdown`, `.jsonc`, `.json5`, `.bash`, `.zsh`, and extensionless
 * scripts are deliberately excluded: the set is an exact, enumerable list of
 * extensions rather than a family of aliases, so every surface agrees on it
 * without a normalization table.
 *
 * Case-insensitive on the extension ("README.MD" is one); everything about
 * the rest of the path is out of scope here — path *safety* is
 * `isSafeRelativePath`'s job and both checks are applied independently.
 */
export function isTextDocPath(path: string): boolean {
  const descriptor = formatDescriptorForPath(path);
  return descriptor !== undefined && descriptor.syncable && descriptor.encoding === "text";
}

/**
 * Image-asset predicate (issue #73): binary image files stored and served as
 * an *opaque* content class — carried as bytes, never merged, never treated
 * as documents. Same exact-set, no-alias stance as `isTextDocPath` (`.jpg`
 * and `.jpeg` are both listed explicitly rather than normalized). `.svg` is
 * INCLUDED, sandboxed (issue #168): every door that serves asset bytes to a
 * browser emits `assetResponseHeaders`, whose SVG arm adds a `sandbox` CSP
 * (opaque origin, no `allow-scripts`) on top of the nosniff/inline/no-store
 * set every asset already carried. An `<img src>` never executes SVG script
 * in the first place; direct navigation to the asset URL is the only path
 * that could, and the sandbox directive is what closes it. Byte cap is the
 * ordinary opaque-class one — no special case.
 */
export function isSyncableAssetPath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".svg")
  );
}

// ---------------------------------------------------------------------------
// Per-class byte ceilings (issue #140 / ADR-013 amendment). Text stays at the
// host-configured document cap; the opaque class (image assets + binary
// documents) gets its own, larger default — always measured on RAW/decoded
// bytes, on every surface, so "the size" means one thing everywhere.
// ---------------------------------------------------------------------------

/** Default per-file cap for opaque content, raw bytes. */
export const DEFAULT_MAX_OPAQUE_DOC_BYTES = 5_000_000;

/**
 * The per-document byte ceiling in force for a path: binary-encoding
 * documents and image assets take the opaque cap, everything else the
 * host-configured text cap. Shared by the #139 doc doors (save gate, PUT
 * envelope formula) and the MCP body limit, so the cap holds per class, not
 * just for text.
 */
export function maxDocBytesForPath(
  path: string,
  textCapBytes: number,
  opaqueCapBytes: number = DEFAULT_MAX_OPAQUE_DOC_BYTES
): number {
  if (isSyncableAssetPath(path)) return opaqueCapBytes;
  return formatDescriptorForPath(path)?.encoding === "binary" ? opaqueCapBytes : textCapBytes;
}

/**
 * Content-Type for a syncable asset path, shared by the local daemon's and
 * cloud host's raw asset routes so the two hosts can never disagree.
 * Returns null for any path outside `isSyncableAssetPath` — callers gate on
 * the predicate first, and the null return keeps that gate honest.
 */
export function assetContentTypeForPath(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return SVG_ASSET_CONTENT_TYPE;
  return null;
}

/** The one SVG media type this codebase serves assets under. */
export const SVG_ASSET_CONTENT_TYPE = "image/svg+xml";

/**
 * Image assets a DOOR may write (issue #473, spec D5): every syncable asset
 * EXCEPT `.svg`. SVG stays readable and syncable (#168 sandboxes it at every
 * read door), but it can carry script, and a write door would be a new way
 * for script to arrive — from agents that have no need to send it. A file
 * dropped into the workspace folder is unaffected; this gates the doors only.
 */
export function isWritableAssetPath(path: string): boolean {
  return isSyncableAssetPath(path) && !path.toLowerCase().endsWith(".svg");
}

/**
 * The raster image type the BYTES say they are (issue #473, spec D5), or null
 * for anything unrecognized. The write doors check this against
 * `assetContentTypeForPath` so the extension can never vouch for the content:
 * markdown or HTML under a `.png` name is refused, not stored and later served
 * as `image/png`. Container signatures only — this proves the type, not that
 * the file decodes.
 */
export function sniffImageContentType(bytes: Uint8Array): string | null {
  const at = (i: number): number => bytes[i] ?? -1;
  const ascii = (from: number, text: string): boolean => {
    for (let i = 0; i < text.length; i++) {
      if (at(from + i) !== text.charCodeAt(i)) return false;
    }
    return true;
  };
  if (
    at(0) === 0x89 &&
    ascii(1, "PNG") &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  ) {
    return "image/png";
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

/**
 * The sandbox policy an SVG asset response carries (issue #168).
 *
 * `sandbox` with NO `allow-scripts` drops the response into an opaque origin
 * with scripting disabled, which is the whole point: an `<img src>` never
 * executes SVG script, so the only script vector a user-authored `.svg` has
 * is a browser NAVIGATING directly to the asset URL, where the document would
 * otherwise run same-origin with the API. `default-src 'none'` additionally
 * stops the file reaching the network (no external fetches, no beacons);
 * `style-src 'unsafe-inline'` and `img-src data:` keep legitimate inline
 * styling and embedded raster data rendering, neither of which can execute.
 *
 * Paired with `X-Content-Type-Options: nosniff` and the exact
 * `image/svg+xml` type at every door — the headers travel together in
 * `assetResponseHeaders`, so a new asset route cannot get half of them.
 */
export const SVG_SANDBOX_CSP =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/**
 * The complete response header set for handing asset bytes to a browser,
 * shared by every door that does so (the daemon/cloud asset route and the
 * guest asset resource) so the two can never disagree about what an SVG
 * response carries. Callers add `Content-Length` (and the guest surface its
 * own `Referrer-Policy`) around it.
 *
 * Keyed on the CONTENT TYPE rather than the path deliberately: every caller
 * has already resolved it through `assetContentTypeForPath` — it is how they
 * gated the route at all — so keying here means the headers and the type
 * actually served are derived once and cannot drift apart.
 */
export function assetResponseHeaders(contentType: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    // The bytes are user content served from the API origin: nosniff keeps a
    // mislabeled file from being interpreted as something executable, and
    // `inline` + `private, no-store` match the image-assets spec (the
    // client's blob URL is the cache).
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store",
  };
  if (contentType === SVG_ASSET_CONTENT_TYPE) {
    headers["Content-Security-Policy"] = SVG_SANDBOX_CSP;
  }
  return headers;
}

/**
 * Resolves `relPath` against the directory of `currentDocPath`, producing a
 * normalized workspace-relative POSIX path (no leading slash). Pure —
 * no node:path — so it is safe in the browser bundle and on the server.
 *
 * A leading "/" denotes a workspace-root-relative path: it resolves from the
 * workspace root, ignoring `currentDocPath`'s directory. A `..` that would
 * escape above root is clamped to root (the segment is simply dropped), so
 * the result can never point outside the workspace.
 *
 * Shared by the web app's link/image resolution (`DmLink`/`DmImage`) and the
 * guest service's referenced-asset allow-list — both sides must resolve a
 * relative markdown target to the same workspace path or the allow-list
 * refuses images the renderer asks for.
 */
export function resolveDocRelativePath(currentDocPath: string, relPath: string): string {
  const isRootAbsolute = relPath.startsWith("/");
  const lastSlash = currentDocPath.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : currentDocPath.slice(0, lastSlash);

  const joined = isRootAbsolute || dir === "" ? relPath : `${dir}/${relPath}`;

  const resolved: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolved.length > 0) resolved.pop();
      // else: .. at root → clamp (discard the segment).
    } else {
      resolved.push(part);
    }
  }
  return resolved.join("/");
}

/**
 * The rendering/editing format of a document, derived purely from its path.
 * Not a wire field — every surface sniffs the extension locally.
 */
export type DocFormat =
  | "markdown"
  | "html"
  | "json"
  | "css"
  | "javascript"
  | "gref"
  | "python"
  | "shell"
  | "docx"
  | "xlsx"
  | "pptx";

/**
 * Content validation applied to DraftMesh-side SAVES only (web editor, MCP
 * save_doc — both daemon writeDocument and the cloud BackendDocStore.save).
 * A JSON doc must parse, so an agent or hand edit can't publish broken data
 * to a live dashboard; a Google reference doc must parse AND carry a usable
 * Drive pointer (issue #143). Deliberately NOT applied on read, list, or
 * sync: files-on-disk-is-truth means an externally-corrupted .json or .gdoc
 * still lists, opens, and syncs.
 */
export type SaveContentValidation =
  | { ok: true }
  | { ok: false; code: "invalid_json" | "invalid_reference"; detail: string };

/**
 * The one descriptor that says everything the contracts layer knows about a
 * document format. This table is the single source of truth the four
 * capability lookups below delegate to, so a new format is one row here plus
 * its own renderer/extractor modules registered per-format in their own
 * layers (web, engine) — the contracts package stays dependency-free.
 *
 * `encoding` and `mergeStrategy` are not consumed by any lookup in this file
 * yet; they are the axes sync (spine 3) and the binary-format work read off
 * the same row rather than re-deriving from the extension.
 */
export interface FormatDescriptor {
  /** The format this row describes. */
  format: DocFormat;
  /**
   * Exact, lowercase extensions (including the dot) that sniff to this format.
   * Matched case-insensitively but with no aliasing — `.htm`, `.markdown`,
   * `.jsonc` and `.json5` are deliberately absent so both ends of the sync
   * wire agree on the set without a normalization table.
   */
  extensions: string[];
  /** How the bytes are carried: diff3-mergeable text vs. opaque binary. */
  encoding: "text" | "binary";
  /**
   * Whether the format carries DraftMesh markers (comments, suggestions,
   * approvals/sign-off). Data, references and script source are never annotated.
   */
  supportsMarkers: boolean;
  /** How two edits reconcile: three-way content merge vs. opaque bytes. */
  mergeStrategy: "diff3" | "opaque";
  /** Whether the format is a stored, servable document format. */
  syncable: boolean;
  /** Optional save-time content gate (see `SaveContentValidation`). Text formats only. */
  saveValidation?: (content: string) => SaveContentValidation;
  /**
   * MIME type the raw-bytes doc door serves this format under (issue #139),
   * mirroring what `assetContentTypeForPath` does for assets. Optional for text
   * formats (their JSON read carries the content); a binary row without one
   * would be served as `application/octet-stream`.
   */
  contentType?: string;
}

function validateJsonForSave(content: string): SaveContentValidation {
  try {
    JSON.parse(content);
    return { ok: true };
  } catch (err) {
    const detail = err instanceof Error ? err.message : "invalid JSON";
    return { ok: false, code: "invalid_json", detail: sanitizeForLog(detail) };
  }
}

/**
 * The format registry. Order matters only for the fallback: `docFormatForPath`
 * is total and returns "markdown" for an unknown extension, so the markdown
 * row is the implicit default rather than a matched extension.
 */
export const FORMAT_DESCRIPTORS: readonly FormatDescriptor[] = [
  {
    format: "markdown",
    extensions: [".md"],
    encoding: "text",
    supportsMarkers: true,
    mergeStrategy: "diff3",
    syncable: true,
  },
  {
    format: "html",
    extensions: [".html"],
    encoding: "text",
    supportsMarkers: true,
    mergeStrategy: "diff3",
    syncable: true,
  },
  {
    format: "css",
    extensions: [".css"],
    encoding: "text",
    supportsMarkers: false,
    mergeStrategy: "diff3",
    syncable: true,
  },
  {
    format: "javascript",
    extensions: [".js"],
    encoding: "text",
    supportsMarkers: false,
    mergeStrategy: "diff3",
    syncable: true,
  },
  {
    format: "json",
    extensions: [".json"],
    encoding: "text",
    supportsMarkers: false,
    mergeStrategy: "diff3",
    syncable: true,
    saveValidation: validateJsonForSave,
  },
  {
    // Google Drive reference documents (issue #143): a tiny JSON pointer file
    // in Drive-for-Desktop's shapes. Text/diff3 like json — the payload is a
    // one-object JSON string, so ordinary text merge is safe — and markerless
    // (a pointer is not prose; nothing to annotate or sign off).
    format: "gref",
    extensions: [".gdoc", ".gsheet", ".gslides"],
    encoding: "text",
    supportsMarkers: false,
    mergeStrategy: "diff3",
    syncable: true,
    saveValidation: validateGoogleReferenceForSave,
  },
  {
    format: "python",
    extensions: [".py"],
    encoding: "text",
    supportsMarkers: false,
    mergeStrategy: "diff3",
    syncable: true,
    contentType: "text/x-python",
  },
  {
    format: "shell",
    extensions: [".sh"],
    encoding: "text",
    supportsMarkers: false,
    mergeStrategy: "diff3",
    syncable: true,
    contentType: "application/x-sh",
  },
  // Office document formats (issue #139): opaque byte containers (ZIP), never
  // marker-annotated, never diff3-merged. `syncable: true` since issue #140
  // (stored as the opaque byte class). No `saveValidation`: the gate's signature is string-typed and there is
  // nothing to parse.
  {
    format: "docx",
    extensions: [".docx"],
    encoding: "binary",
    supportsMarkers: false,
    mergeStrategy: "opaque",
    syncable: true,
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  {
    format: "xlsx",
    extensions: [".xlsx"],
    encoding: "binary",
    supportsMarkers: false,
    mergeStrategy: "opaque",
    syncable: true,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  {
    format: "pptx",
    extensions: [".pptx"],
    encoding: "binary",
    supportsMarkers: false,
    mergeStrategy: "opaque",
    syncable: true,
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
];

const DESCRIPTOR_BY_FORMAT = new Map<DocFormat, FormatDescriptor>(
  FORMAT_DESCRIPTORS.map((d) => [d.format, d])
);

/**
 * The descriptor whose extension set the path matches exactly (case-
 * insensitive), or `undefined` for a path outside every known format. This is
 * the exact-match lookup the path predicates gate on; `docFormatForPath`
 * layers the markdown fallback on top for callers that already know the path
 * is a document.
 */
export function formatDescriptorForPath(path: string): FormatDescriptor | undefined {
  const lower = path.toLowerCase();
  return FORMAT_DESCRIPTORS.find((d) => d.extensions.some((ext) => lower.endsWith(ext)));
}

/**
 * The single extension sniff shared by the engine and the web app: `.html`
 * (case-insensitive) is an HTML document, `.json` is a JSON data document,
 * `.gdoc` / `.gsheet` / `.gslides` are Google reference documents, and `.py`
 * / `.sh` and `.css` / `.js` are literal source documents. Everything else is
 * treated as Markdown. Deliberately total — a path with no extension, or an
 * extension nobody recognizes, falls back to "markdown" rather than erroring,
 * because callers reach here only for paths that are already known to be
 * documents.
 *
 * `.jsonc` / `.json5` are NOT json: the extension set is exact, matching the
 * same no-alias stance that excludes `.htm` and `.markdown`.
 */
export function docFormatForPath(path: string): DocFormat {
  return formatDescriptorForPath(path)?.format ?? "markdown";
}

/**
 * Whether a document format carries DraftMesh markers (comments, suggestions,
 * approvals/sign-off). The single source of truth for capability gating: the
 * engine's marker transforms, the web UI, and the MCP tools all consult this
 * rather than hand-rolling format checks. JSON docs are data stores — they
 * hold dashboard data for HTML docs and are edited directly or via MCP
 * save_doc, never annotated. Google reference docs are pointers and script
 * docs are literal source — both are likewise markerless, and this capability
 * is what gates comment/sign-off operations off for them too.
 */
export function supportsMarkers(format: DocFormat): boolean {
  return DESCRIPTOR_BY_FORMAT.get(format)?.supportsMarkers ?? true;
}

/**
 * Whether an exact, registered document path can carry DraftMesh markers.
 * Unlike `docFormatForPath`, this deliberately does not apply the Markdown
 * fallback: an unknown extension must not enter marker-processing work or
 * consume one of its bounded per-commit path slots.
 */
export function isMarkerCapableDocPath(path: string): boolean {
  return formatDescriptorForPath(path)?.supportsMarkers === true;
}

export function validateDocContentForSave(path: string, content: string): SaveContentValidation {
  const descriptor = formatDescriptorForPath(path);
  return descriptor?.saveValidation?.(content) ?? { ok: true };
}

/**
 * "Is a document at all" — the path matches SOME registered format row
 * (issue #139). This — not `isTextDocPath` — is what the document surfaces
 * (listing, read, save, history, rename) gate on, since binary document rows
 * are stored documents too. An
 * unregistered extension (`.zip`, `.txt`) stays a non-document everywhere:
 * gating the surfaces here is what closes `docFormatForPath`'s total markdown
 * fallback as a trap for real binary files.
 */
export function isKnownDocPath(path: string): boolean {
  return formatDescriptorForPath(path) !== undefined;
}

/**
 * Document-listing scope: every registered document format, plus
 * `.markdown`. Deliberately *wider* than `isTextDocPath`. The `.markdown`
 * arm is the retired local lister's; the hosted store gates on
 * `isKnownDocPath`, so it never holds a `.markdown` file.
 */
export function isListableDocPath(path: string): boolean {
  return isKnownDocPath(path) || path.toLowerCase().endsWith(".markdown");
}

/**
 * Issue #1648 (specs/document-delete-design.md §4.1): the response header on
 * an image asset read (`GET /v1/workspaces/{ws}/assets/{path}`) that names
 * the workspace version the bytes were read at. The body is raw bytes, so the
 * version cannot ride it; a delete of the image sends this value as its base.
 * A document read names its version in its JSON body instead.
 */
export const ASSET_VERSION_HEADER = "X-DraftMesh-Version-Id";
