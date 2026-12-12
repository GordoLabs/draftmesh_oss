// ---------------------------------------------------------------------------
// The commit graph's persisted shapes and their canonical codec.
//
// A `StoredCommit` and a `TreeManifest` are the only structured objects a
// commit-graph store persists (blobs are raw bytes). Both encode to canonical
// JSON — the declared field order, no extra whitespace — so equal objects are
// equal bytes, and both decode through a validator that refuses anything it
// would not have written: a corrupt object read back from disk or a bucket is
// a typed `Error("store: corrupt …")`, never a crash or a half-trusted value.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import type { WorkspaceCommitKind } from "@draftmesh/engine/version/backend";

export type StoredEncoding = "utf8" | "binary";
export interface TreeEntry {
  sha256: string;
  bytes: number;
  enc: StoredEncoding;
}

/** One commit as persisted (canonical JSON = this field order, no extra whitespace). */
export interface StoredCommit {
  v: 1;
  id: string; // ULID
  parent: string | null;
  seq: number; // 1 = root; parent.seq + 1
  createdAt: number; // ms since epoch (input.author.timestampMs ?? now())
  author: { name: string; email: string };
  committer: { name: string; email: string } | null;
  message: string;
  kind: WorkspaceCommitKind | null;
  /** Paths whose bytes changed vs parent, sorted: [path, entry] written, [path, null] deleted. */
  changes: Array<[string, TreeEntry | null]>;
  /** sha256 of a TreeManifest blob: set on seq 1 and every checkpointEvery-th commit, else null. */
  tree: string | null;
}

/** Full tree, stored as a content-addressed blob; entries sorted by path. */
export interface TreeManifest {
  v: 1;
  entries: Array<[string, TreeEntry]>;
}

/** Lower-case hex sha256 of the bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A content address as the kit writes it. Checked before any layer sees an oid. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;
/** A commit id as the kit mints it (a ULID's alphabet and length). Checked before any layer sees an id. */
export const COMMIT_ID = /^[0-9A-Za-z]{26}$/;

/** The memory backend's path rule: relative, `/`-separated, no empty, `.` or `..` segment. */
export function isValidPath(path: string): boolean {
  return !(
    typeof path !== "string" ||
    path === "" ||
    path.startsWith("/") ||
    path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  );
}

/** Throws the memory backend's `version store: invalid path` error for a path `isValidPath` refuses. */
export function requirePath(path: string): void {
  if (!isValidPath(path)) throw new Error(`version store: invalid path "${path}"`);
}

/** UTF-16 code-unit order (never localeCompare). */
export const codeUnitCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const COMMIT_KINDS: ReadonlySet<string> = new Set<WorkspaceCommitKind>([
  "save",
  "marker",
  "decision",
  "approval",
  "rollback",
  "rename",
  "import",
  "delete",
  "takedown",
]);

const COMMIT_KEYS = ["v", "id", "parent", "seq", "createdAt", "author", "committer", "message", "kind", "changes", "tree"];

const entryOut = (e: TreeEntry): TreeEntry => ({ sha256: e.sha256, bytes: e.bytes, enc: e.enc });
const personOut = (p: { name: string; email: string }) => ({ name: p.name, email: p.email });

/** Canonical JSON for a StoredCommit (declared field order; arrays as given). */
export function encodeStoredCommit(c: StoredCommit): string {
  return JSON.stringify({
    v: c.v,
    id: c.id,
    parent: c.parent,
    seq: c.seq,
    createdAt: c.createdAt,
    author: personOut(c.author),
    committer: c.committer === null ? null : personOut(c.committer),
    message: c.message,
    kind: c.kind,
    changes: c.changes.map(([path, e]) => [path, e === null ? null : entryOut(e)]),
    tree: c.tree,
  });
}

/** Canonical JSON bytes (UTF-8) for a TreeManifest. */
export function encodeTreeManifest(m: TreeManifest): Uint8Array {
  return Buffer.from(JSON.stringify({ v: m.v, entries: m.entries.map(([path, e]) => [path, entryOut(e)]) }), "utf8");
}

// ---- validation -------------------------------------------------------------

class Shape extends Error {}
function check(ok: boolean): asserts ok {
  if (!ok) throw new Shape();
}

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): void {
  const own = Object.keys(o);
  check(own.length === keys.length && keys.every((k) => Object.hasOwn(o, k)));
}

function person(x: unknown): { name: string; email: string } {
  check(isPlainObject(x));
  exactKeys(x, ["name", "email"]);
  check(typeof x.name === "string" && typeof x.email === "string");
  return { name: x.name as string, email: x.email as string };
}

function treeEntry(x: unknown): TreeEntry {
  check(isPlainObject(x));
  exactKeys(x, ["sha256", "bytes", "enc"]);
  check(typeof x.sha256 === "string" && SHA256_HEX.test(x.sha256));
  check(typeof x.bytes === "number" && Number.isSafeInteger(x.bytes) && x.bytes >= 0);
  check(x.enc === "utf8" || x.enc === "binary");
  return { sha256: x.sha256 as string, bytes: x.bytes as number, enc: x.enc as StoredEncoding };
}

/** `[path, T]` pairs with valid paths in strictly ascending code-unit order (sorted, unique). */
function sortedPairs<T>(x: unknown, value: (v: unknown) => T): Array<[string, T]> {
  check(Array.isArray(x));
  const out: Array<[string, T]> = [];
  let prev: string | null = null;
  for (const pair of x as unknown[]) {
    check(Array.isArray(pair) && pair.length === 2);
    const [path, v] = pair as [unknown, unknown];
    check(typeof path === "string" && isValidPath(path));
    check(prev === null || prev < (path as string));
    prev = path as string;
    out.push([path as string, value(v)]);
  }
  return out;
}

function parseJson(json: string): unknown {
  check(typeof json === "string");
  try {
    return JSON.parse(json);
  } catch {
    throw new Shape();
  }
}

/**
 * Decode and validate one commit. Throws `Error("store: corrupt commit <id>")`
 * on any shape error (`<id>` = `expectedId` when given, else the object's own
 * id when it has a well-formed one, else "?"), and when `expectedId` is given
 * and the object names another id.
 */
export function decodeStoredCommit(json: string, expectedId?: string): StoredCommit {
  let parsed: unknown;
  try {
    parsed = parseJson(json);
    const o = parsed;
    check(isPlainObject(o));
    exactKeys(o, COMMIT_KEYS);
    check(o.v === 1);
    check(typeof o.id === "string" && COMMIT_ID.test(o.id));
    check(expectedId === undefined || o.id === expectedId);
    check(o.parent === null || (typeof o.parent === "string" && COMMIT_ID.test(o.parent)));
    check(typeof o.seq === "number" && Number.isSafeInteger(o.seq) && o.seq >= 1);
    check((o.parent === null) === (o.seq === 1));
    check(typeof o.createdAt === "number" && Number.isSafeInteger(o.createdAt));
    const author = person(o.author);
    const committer = o.committer === null ? null : person(o.committer);
    check(typeof o.message === "string");
    check(o.kind === null || (typeof o.kind === "string" && COMMIT_KINDS.has(o.kind)));
    const changes = sortedPairs(o.changes, (v) => (v === null ? null : treeEntry(v)));
    check(o.tree === null || (typeof o.tree === "string" && SHA256_HEX.test(o.tree)));
    return {
      v: 1,
      id: o.id as string,
      parent: o.parent as string | null,
      seq: o.seq as number,
      createdAt: o.createdAt as number,
      author,
      committer,
      message: o.message as string,
      kind: o.kind as WorkspaceCommitKind | null,
      changes,
      tree: o.tree as string | null,
    };
  } catch (err) {
    if (!(err instanceof Shape)) throw err;
    const ownId =
      isPlainObject(parsed) && typeof parsed.id === "string" && COMMIT_ID.test(parsed.id) ? parsed.id : "?";
    const named = expectedId !== undefined && COMMIT_ID.test(expectedId) ? expectedId : ownId;
    throw new Error(`store: corrupt commit ${named}`);
  }
}

/**
 * Decode and validate a tree manifest. Throws `Error("store: corrupt tree <sha>")`
 * (`<sha>` = `expectedSha` when given, else "?") on any shape error, invalid
 * UTF-8, or — when `expectedSha` is given — bytes that do not hash to it.
 */
export function decodeTreeManifest(bytes: Uint8Array, expectedSha?: string): TreeManifest {
  try {
    check(bytes instanceof Uint8Array);
    check(expectedSha === undefined || sha256Hex(bytes) === expectedSha);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Shape();
    }
    const o = parseJson(text);
    check(isPlainObject(o));
    exactKeys(o, ["v", "entries"]);
    check(o.v === 1);
    return { v: 1, entries: sortedPairs(o.entries, treeEntry) };
  } catch (err) {
    if (!(err instanceof Shape)) throw err;
    const named = expectedSha !== undefined && SHA256_HEX.test(expectedSha) ? expectedSha : "?";
    throw new Error(`store: corrupt tree ${named}`);
  }
}
