// ---------------------------------------------------------------------------
// The VersionBackend contract: the OBSERVABLE behaviour every version-store
// adapter (memory, Postgres, filesystem, S3, GitHub, ...) must show, as plain
// async cases with no test-runner dependency. Assertions use
// `node:assert/strict`, so a failing case throws `AssertionError`.
//
// The cases split into a CORE suite every adapter passes and opt-in
// CAPABILITY suites (`BackendCapability`) for the seam's optional methods. A
// case whose parts need different capabilities is split and keeps its legacy
// letter ("C: ...", "C-ancestry: ...").
//
// Version ids are opaque: a case never parses, compares or sorts them; order
// comes only from `log()`. Id shape, timestamp precision and blob addressing
// vary by adapter and are declared as `BackendContractTraits`.
//
//   for (const c of backendContractCases(capabilities)) it(c.name, () => c.run(harness));
//
// A case that fails on the memory backend is a wrong case: fix the case.
// ---------------------------------------------------------------------------

import assert from "node:assert/strict";
import { AssertionError } from "node:assert";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { DocumentMovedError, InvalidCursorError } from "./backend.js";
import type { CommitInput, FileContent, TombstonePage, VersionBackend } from "./backend.js";
import type { DocVersionIndex } from "../history/version-index.js";

export type BackendCapability =
  | "blob-address" // pathOidAt, blobOids, readBlob, blobEntries
  | "stage-blob" // stageBlob                                        (Q, Q2)
  | "ancestry" // ancestorWithin                                   (C part, J3)
  | "version-index" // DocVersionIndex.versionsOf answers exactly (never null in the contract)
  | "resolve-token" // resolveVersionToken: own ids → id, anything else → null   (L2 part)
  | "alias" // harness.addAlias + resolveVersionToken over aliases      (L2 part)
  | "tombstones" // tombstones                                       (E part, E2)
  | "lineage"; // unreadableVersions, unreadablePathsAt, pathWall, renamedFrom (E3, E4, E5)

export const ALL_BACKEND_CAPABILITIES: ReadonlySet<BackendCapability> = new Set<BackendCapability>([
  "blob-address",
  "stage-blob",
  "ancestry",
  "version-index",
  "resolve-token",
  "alias",
  "tombstones",
  "lineage",
]);

export interface BackendContractTraits {
  /** Every commit id matches this. Default ULID: /^[0-9A-HJKMNP-TV-Z]{26}$/. GitHub: /^[0-9a-f]{40}$/. */
  idPattern?: RegExp;
  /** VersionEntry.createdAt equals the input timestampMs truncated to this precision. Default 1. GitHub: 1000. */
  timePrecisionMs?: number;
  /** oid === sha256(bytes) lower-case hex. Default true. GitHub: false (git blob sha1) — then the
   *  contract asserts only: equal bytes ⇔ equal oid, and readBlob(oid) round-trips the bytes. */
  oidIsSha256?: boolean;
}

export interface BackendContractHarness {
  /** A fresh, empty, isolated workspace. `scope` names the shared physical store it lives in
   *  (memory: tenant id; postgres: tenant id; fs: tmp root; s3: bucket; github: repo). */
  fresh(): Promise<{ scope: string; workspaceId: string; backend: VersionBackend }>;
  /** Another fresh workspace in the same scope (case M). Optional: without it M uses two fresh(). */
  workspaceIn?(scope: string): Promise<{ workspaceId: string; backend: VersionBackend }>;
  /** Required iff capabilities has "alias". */
  addAlias?(scope: string, workspaceId: string, legacyOid: string, commitId: string): Promise<void>;
  capabilities: ReadonlySet<BackendCapability>;
  traits?: BackendContractTraits;
}

export interface BackendContractCase {
  /** Stable; begins with the legacy letter ("B: …", "E2: …"); a split case keeps the letter plus a
   *  suffix ("C: …", "C-ancestry: …"). */
  name: string;
  suite: "core" | BackendCapability;
  run(h: BackendContractHarness): Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const AUTHOR = { name: "Ada", email: "ada@example.com" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80, 0xc3]);

/** The seam with every optional method present and the version index — what a capability case asks for. */
type FullBackend = VersionBackend &
  DocVersionIndex &
  Required<
    Pick<
      VersionBackend,
      | "stageBlob"
      | "ancestorWithin"
      | "resolveVersionToken"
      | "pathOidAt"
      | "readFile"
      | "blobOids"
      | "readBlob"
      | "blobEntries"
      | "tombstones"
      | "unreadableVersions"
      | "unreadablePathsAt"
      | "pathWall"
      | "renamedFrom"
    >
  >;

/** Assert `backend` has each named method; answer it typed as the full surface. */
function need(backend: VersionBackend, ...methods: (keyof FullBackend)[]): FullBackend {
  for (const m of methods) {
    assert.equal(
      typeof (backend as unknown as Record<string, unknown>)[m],
      "function",
      `backend contract: this capability needs backend.${String(m)}()`
    );
  }
  return backend as FullBackend;
}

function sha256(content: FileContent): string {
  return createHash("sha256")
    .update(typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content))
    .digest("hex");
}

function toBuffer(c: FileContent): Buffer {
  return typeof c === "string" ? Buffer.from(c, "utf8") : Buffer.from(c.buffer, c.byteOffset, c.byteLength);
}

function bytesEqual(a: FileContent | null | undefined, b: FileContent): boolean {
  if (a === null || a === undefined) return false;
  return toBuffer(a).equals(toBuffer(b));
}

function byteLength(c: FileContent): number {
  return toBuffer(c).byteLength;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    !(v instanceof Uint8Array) &&
    !(v instanceof Map) &&
    !(v instanceof Set) &&
    !(v instanceof Date) &&
    !(v instanceof RegExp)
  );
}

/**
 * Normalise for a `toEqual`-style comparison: plain objects lose their
 * prototype and their `undefined`-valued keys, byte arrays become plain
 * `Uint8Array`s, Maps and Sets keep their shape.
 */
function normalise(v: unknown): unknown {
  if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  if (Array.isArray(v)) return v.map(normalise);
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, normalise(x)]));
  if (v instanceof Set) return new Set([...v].map(normalise));
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      const x = v[k];
      if (x !== undefined) out[k] = normalise(x);
    }
    return out;
  }
  return v;
}

/**
 * An optional assertion message as the trailing arguments to pass on: none
 * when it is absent. Node 26's `node:assert` takes the message as rest
 * arguments and throws a `TypeError` (`ERR_INVALID_ARG_TYPE`) on a failing
 * assertion that was handed an explicit `undefined`, where earlier versions
 * treated it as "no message" — so a failed case would stop being an
 * `AssertionError`.
 */
function given(message: string | undefined): [] | [string] {
  return message === undefined ? [] : [message];
}

/** Deep equality with `toEqual` semantics (prototype-blind, undefined keys dropped, bytes by value). */
function assertEqual(actual: unknown, expected: unknown, message?: string): void {
  assert.deepStrictEqual(normalise(actual), normalise(expected), ...given(message));
}

/** `toMatchObject`: deep-equal on the keys of `partial` only; arrays element by element. */
function assertMatches(actual: unknown, partial: unknown, message?: string, at = "$"): void {
  if (Array.isArray(partial)) {
    assert.ok(Array.isArray(actual), message ?? `${at}: expected an array`);
    assert.equal(actual.length, partial.length, message ?? `${at}: array length`);
    partial.forEach((p, i) => assertMatches(actual[i], p, message, `${at}[${i}]`));
    return;
  }
  if (isPlainObject(partial)) {
    assert.ok(typeof actual === "object" && actual !== null, message ?? `${at}: expected an object`);
    const obj = actual as Record<string, unknown>;
    for (const k of Object.keys(partial)) assertMatches(obj[k], partial[k], message, `${at}.${k}`);
    return;
  }
  assertEqual(actual, partial, message ?? at);
}

/** The promise rejects with an error whose `code` is `code`. Any other outcome is an `AssertionError`. */
async function assertCode(p: Promise<unknown>, code: string, message?: string): Promise<void> {
  await assert.rejects(
    p,
    (err: unknown) => {
      assert.equal((err as { code?: unknown } | null)?.code, code, ...given(message));
      return true;
    },
    ...given(message)
  );
}

/** The promise rejects with an instance of `cls`. */
async function assertRejectsWith(
  p: Promise<unknown>,
  cls: new (...args: never[]) => Error,
  message?: string
): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof cls, message ?? `expected ${cls.name}, got ${String(err)}`);
    return true;
  });
}

/** Two id lists hold the same ids (order and duplicates ignored; ids are never sorted). */
function assertSameIds(actual: Iterable<string>, expected: Iterable<string>, message?: string): void {
  const a = new Set(actual);
  const e = new Set(expected);
  const missing = [...e].filter((x) => !a.has(x));
  const extra = [...a].filter((x) => !e.has(x));
  if (missing.length > 0 || extra.length > 0) {
    throw new AssertionError({
      message: `${message ?? "id sets differ"}: missing ${JSON.stringify(missing)}, extra ${JSON.stringify(extra)}`,
      actual: [...a],
      expected: [...e],
      operator: "sameIds",
    });
  }
}

const byPath = <T extends { path: string }>(xs: T[]): T[] =>
  [...xs].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));

const sortedStrings = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Read through `readFile` when the backend has one, else the snapshot (core never needs an optional). */
async function readAt(backend: VersionBackend, ref: string, path: string): Promise<FileContent | null> {
  if (backend.readFile !== undefined) return backend.readFile(ref, path);
  const snap = await backend.snapshot(ref, { include: (p) => p === path });
  return Object.hasOwn(snap, path) ? (snap[path] as FileContent) : null;
}

function idPattern(h: BackendContractHarness): RegExp {
  return h.traits?.idPattern ?? ULID_PATTERN;
}

function sha256Oids(h: BackendContractHarness): boolean {
  return h.traits?.oidIsSha256 !== false;
}

/** A well-formed id (by the harness's `idPattern`) that names no commit. */
function unknownId(h: BackendContractHarness): string {
  const p = idPattern(h);
  for (const c of [ulid(), "f".repeat(40), "0".repeat(26), "f".repeat(64)]) if (p.test(c)) return c;
  return ulid();
}

let clock = Date.UTC(2026, 10, 6, 12, 0, 0, 123);
function input(files: Record<string, FileContent>, extra: Partial<CommitInput> = {}): CommitInput {
  clock += 1000;
  return { files, message: `m${clock}`, author: { ...AUTHOR, timestampMs: clock }, ...extra };
}

/** Another empty workspace in the same scope when the harness can make one, else a fresh one. */
async function sibling(h: BackendContractHarness, scope: string): Promise<VersionBackend> {
  return h.workspaceIn !== undefined ? (await h.workspaceIn(scope)).backend : (await h.fresh()).backend;
}

/** A restore as the doc store writes it: the deleted bytes at their last version, kind rollback. */
async function restoreDeleted(backend: FullBackend, path: string): Promise<string> {
  const [t] = (await backend.tombstones({ path, limit: 1 })).tombstones;
  assert.ok(t !== undefined, `${path} is restorable`);
  const bytes = await readAt(backend, t.lastVersionId, path);
  assert.ok(bytes !== null, `${path} reads at its last version`);
  return backend.commit(input({ [path]: bytes }, { kind: "rollback", message: `restore ${path}` }));
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const CASES: BackendContractCase[] = [
  {
    name: "A: an empty workspace has no head, an empty log, and refuses snapshot/readFile with NotFoundError",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      assert.equal(await backend.head(), null);
      assert.equal(await backend.head("main"), null);
      assert.equal(await backend.head("nope"), null);
      assertEqual(await backend.log(), { entries: [], nextCursor: null });
      assert.equal(await backend.parentOf(), null);
      await assertCode(backend.snapshot("main"), "NotFoundError");
      await assertCode(readAt(backend, "main", "a.md"), "NotFoundError");
    },
  },
  {
    name: "B: the root commit — id, log entry, reads, binary bytes and the include filter",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const timestampMs = Date.UTC(2026, 10, 6, 9, 30, 15, 456);
      const precision = h.traits?.timePrecisionMs ?? 1;
      const root = await backend.commit({
        files: { "a.md": "A1\n", "b.md": "B1\n", "img.png": PNG },
        message: "root",
        author: { ...AUTHOR, timestampMs },
      });
      assert.match(root, idPattern(h));
      assert.equal(await backend.head(), root);
      const page = await backend.log();
      assert.equal(page.nextCursor, null);
      assert.equal(page.entries.length, 1);
      assertMatches(page.entries[0], {
        id: root,
        message: "root",
        createdAt: new Date(Math.floor(timestampMs / precision) * precision).toISOString(),
        authorName: AUTHOR.name,
        authorEmail: AUTHOR.email,
        committerName: AUTHOR.name,
        committerEmail: AUTHOR.email,
      });
      const snap = await backend.snapshot("main");
      assertEqual(sortedStrings(Object.keys(snap)), ["a.md", "b.md", "img.png"]);
      assert.equal(snap["a.md"], "A1\n");
      assert.notEqual(typeof snap["img.png"], "string");
      assert.ok(bytesEqual(snap["img.png"], PNG), "binary bytes round-trip");
      assert.equal(byteLength(snap["img.png"]!), PNG.byteLength);
      assert.equal(await readAt(backend, root, "b.md"), "B1\n");
      assert.equal(await readAt(backend, "main", "missing.md"), null);
      assertEqual(await backend.snapshot("main", { include: (p) => p === "a.md" }), { "a.md": "A1\n" });
    },
  },
  {
    name: "B-blob-address: oids, the include filter, blob reads and sizes",
    suite: "blob-address",
    async run(h) {
      const backend = need((await h.fresh()).backend, "pathOidAt", "blobOids", "readBlob", "blobEntries");
      await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n", "img.png": PNG, "a-copy.md": "A1\n" }));
      const oidA = await backend.pathOidAt("main", "a.md");
      const oidB = await backend.pathOidAt("main", "b.md");
      const oidPng = await backend.pathOidAt("main", "img.png");
      assert.ok(oidA !== null && oidB !== null && oidPng !== null);
      assert.equal(await backend.pathOidAt("main", "missing.md"), null);
      if (sha256Oids(h)) {
        assert.equal(oidA, sha256("A1\n"));
        assert.equal(oidB, sha256("B1\n"));
        assert.equal(oidPng, sha256(PNG));
      }
      // Equal bytes ⇔ equal oid.
      assert.equal(await backend.pathOidAt("main", "a-copy.md"), oidA);
      assert.notEqual(oidA, oidB);
      assert.notEqual(oidA, oidPng);
      assertEqual(Object.fromEntries(await backend.blobOids("main")), {
        "a.md": oidA,
        "a-copy.md": oidA,
        "b.md": oidB,
        "img.png": oidPng,
      });
      const mdOnly = await backend.blobOids("main", { include: (p) => p.endsWith(".md") });
      assertEqual(sortedStrings(mdOnly.keys()), ["a-copy.md", "a.md", "b.md"]);
      assert.equal(await backend.readBlob(oidB), "B1\n");
      assert.ok(bytesEqual(await backend.readBlob(oidPng), PNG), "readBlob round-trips binary bytes");
      assertEqual(Object.fromEntries(await backend.blobEntries("main")), {
        "a.md": { oid: oidA, bytes: 3 },
        "a-copy.md": { oid: oidA, bytes: 3 },
        "b.md": { oid: oidB, bytes: 3 },
        "img.png": { oid: oidPng, bytes: PNG.byteLength },
      });
    },
  },
  {
    name: "C: a second commit — committer passthrough, diff, as-of reads and parentOf",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n" }));
      const c2 = await backend.commit(
        input({ "a.md": "A2\n" }, { committer: { name: "Op", email: "op@example.com" }, kind: "marker" })
      );
      assertMatches((await backend.log({ limit: 1 })).entries[0], {
        id: c2,
        authorName: AUTHOR.name,
        committerName: "Op",
        committerEmail: "op@example.com",
      });
      assertEqual(await backend.diff(root, c2), [{ path: "a.md", status: "modified" }]);
      assertEqual(await backend.diff(c2, root), [{ path: "a.md", status: "modified" }]);
      assertEqual(await backend.diff(c2, c2), []);
      assert.equal(await readAt(backend, root, "a.md"), "A1\n");
      assert.equal(await readAt(backend, c2, "a.md"), "A2\n");
      assert.equal(await readAt(backend, c2, "b.md"), "B1\n");
      assert.equal(await backend.parentOf(c2), root);
      assert.equal(await backend.parentOf(), root);
      assert.equal(await backend.parentOf(root), null);
    },
  },
  {
    name: "C-blob-address: an edited path changes its oid, an untouched one keeps it",
    suite: "blob-address",
    async run(h) {
      const backend = need((await h.fresh()).backend, "pathOidAt");
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n" }));
      const c2 = await backend.commit(input({ "a.md": "A2\n" }));
      assert.notEqual(await backend.pathOidAt(root, "a.md"), await backend.pathOidAt(c2, "a.md"));
      assert.equal(await backend.pathOidAt(root, "b.md"), await backend.pathOidAt(c2, "b.md"));
    },
  },
  {
    name: "C-ancestry: ancestorWithin counts the tip itself within the limit",
    suite: "ancestry",
    async run(h) {
      const backend = need((await h.fresh()).backend, "ancestorWithin");
      const root = await backend.commit(input({ "a.md": "A1\n" }));
      const c2 = await backend.commit(input({ "a.md": "A2\n" }));
      assert.equal(await backend.ancestorWithin(c2, root, 2), true);
      assert.equal(await backend.ancestorWithin(c2, root, 1), false);
      assert.equal(await backend.ancestorWithin(c2, c2, 1), true);
      assert.equal(await backend.ancestorWithin(root, c2, 5), false);
    },
  },
  {
    name: "C-version-index: versionsOf lists the versions that changed a path, newest first, bounded",
    suite: "version-index",
    async run(h) {
      const backend = need((await h.fresh()).backend, "versionsOf");
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n" }));
      const c2 = await backend.commit(input({ "a.md": "A2\n" }));
      const both = [
        { id: c2, parentId: root },
        { id: root, parentId: null },
      ];
      assertEqual(await backend.versionsOf({ path: "a.md", from: c2, inclusive: true, limit: 10 }), {
        versions: both,
        exhausted: true,
      });
      assertEqual(await backend.versionsOf({ path: "b.md", from: c2, inclusive: true, limit: 10 }), {
        versions: [{ id: root, parentId: null }],
        exhausted: true,
      });
      assertEqual(await backend.versionsOf({ path: "a.md", from: c2, inclusive: false, limit: 10 }), {
        versions: [{ id: root, parentId: null }],
        exhausted: true,
      });
      assertEqual(await backend.versionsOf({ path: "a.md", from: c2, inclusive: true, limit: 1 }), {
        versions: [{ id: c2, parentId: root }],
        exhausted: false,
      });
      assertEqual(
        await backend.versionsOf({ path: "a.md", from: c2, inclusive: true, limit: Number.POSITIVE_INFINITY }),
        { versions: both, exhausted: true }
      );
      assert.equal(await backend.versionsOf({ path: "a.md", from: unknownId(h), inclusive: true, limit: 10 }), null);
    },
  },
  {
    name: "D: log pages newest-first with git's strict-older cursor, ref starts, and typed misses",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const ids: string[] = [];
      for (let i = 1; i <= 7; i++) ids.push(await backend.commit(input({ "a.md": `v${i}\n` })));
      const newestFirst = [...ids].reverse();
      const p1 = await backend.log({ limit: 3 });
      assertEqual(p1.entries.map((e) => e.id), newestFirst.slice(0, 3));
      assert.equal(p1.nextCursor, newestFirst[2]);
      const p2 = await backend.log({ limit: 3, cursor: p1.nextCursor });
      assertEqual(p2.entries.map((e) => e.id), newestFirst.slice(3, 6));
      assert.equal(p2.nextCursor, newestFirst[5]);
      const p3 = await backend.log({ limit: 3, cursor: p2.nextCursor });
      assertEqual(p3.entries.map((e) => e.id), newestFirst.slice(6));
      assert.equal(p3.nextCursor, null);
      const exact = await backend.log({ limit: 1, cursor: ids[1] });
      assert.equal(exact.nextCursor, null);
      assertEqual(exact.entries.map((e) => e.id), [ids[0]]);
      const fromFourth = await backend.log({ limit: 3, ref: ids[3] });
      assertEqual(fromFourth.entries.map((e) => e.id), [ids[3], ids[2], ids[1]]);
      assert.equal(fromFourth.nextCursor, ids[1]);
      await assertRejectsWith(backend.log({ cursor: "nope" }), InvalidCursorError);
      assertEqual(await backend.log({ ref: "nope" }), { entries: [], nextCursor: null });
      assertEqual(await backend.log({ cursor: ids[0] }), { entries: [], nextCursor: null });
      assertEqual((await backend.log()).entries.map((e) => e.id), newestFirst);
      assertEqual(await backend.log({ limit: 0 }), { entries: [], nextCursor: null });
    },
  },
  {
    name: "E: delete removes the path; deleting an absent path is a no-op commit; re-create starts over",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n" }));
      const prev = await backend.commit(input({ "a.md": "A2\n" }));
      const del = await backend.commit(input({}, { deletePaths: ["b.md"], kind: "delete" }));
      assertEqual(Object.keys(await backend.snapshot(del)), ["a.md"]);
      assert.equal(await readAt(backend, "main", "b.md"), null);
      assert.equal(await readAt(backend, prev, "b.md"), "B1\n");
      assertEqual(await backend.diff(prev, del), [{ path: "b.md", status: "deleted" }]);
      assertEqual(await backend.diff(del, prev), [{ path: "b.md", status: "added" }]);
      const noop = await backend.commit(input({}, { deletePaths: ["b.md", "never.md"], kind: "delete" }));
      assert.equal(await backend.head(), noop);
      assert.notEqual(noop, del);
      assertEqual(await backend.diff(del, noop), []);
      await backend.commit(input({ "b.md": "B2\n" }));
      assert.equal((await backend.snapshot("main"))["b.md"], "B2\n");
      assert.ok(!Object.hasOwn(await backend.snapshot(del), "b.md"), "b.md stays deleted at the delete");
      assert.equal(await readAt(backend, root, "b.md"), "B1\n");
    },
  },
  {
    name: "E-tombstones: a delete leaves a tombstone at the path, and a re-create takes it away",
    suite: "tombstones",
    async run(h) {
      const backend = need((await h.fresh()).backend, "tombstones");
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n" }));
      const del = await backend.commit(input({}, { deletePaths: ["b.md"], kind: "delete" }));
      assertMatches((await backend.tombstones({ path: "b.md", limit: 1 })).tombstones, [
        { path: "b.md", deleteVersionId: del, lastVersionId: root },
      ]);
      await backend.commit(input({ "b.md": "B2\n" }));
      assertEqual(await backend.tombstones({ path: "b.md", limit: 1 }), { tombstones: [], nextCursor: null });
    },
  },
  {
    name: "E-version-index: a delete is a version of the path, and a re-created path keeps its earlier life",
    suite: "version-index",
    async run(h) {
      const backend = need((await h.fresh()).backend, "versionsOf");
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n" }));
      const prev = await backend.commit(input({ "a.md": "A2\n" }));
      const del = await backend.commit(input({}, { deletePaths: ["b.md"], kind: "delete" }));
      assertEqual(await backend.versionsOf({ path: "b.md", from: del, inclusive: true, limit: 10 }), {
        versions: [
          { id: del, parentId: prev },
          { id: root, parentId: null },
        ],
        exhausted: true,
      });
      const noop = await backend.commit(input({}, { deletePaths: ["b.md", "never.md"], kind: "delete" }));
      const recreate = await backend.commit(input({ "b.md": "B2\n" }));
      assertEqual(await backend.versionsOf({ path: "b.md", from: recreate, inclusive: true, limit: 10 }), {
        versions: [
          { id: recreate, parentId: noop },
          { id: del, parentId: prev },
          { id: root, parentId: null },
        ],
        exhausted: true,
      });
    },
  },
  {
    // Issue #1648 (specs/document-delete-design.md §4.3): what a delete
    // removed and nothing brought back. Order within one commit is the
    // backend's row order, never the path's: compare those as sets.
    name: "E2: tombstones lists each path a delete removed and nothing brought back, newest first, paged",
    suite: "tombstones",
    async run(h) {
      const backend = need((await h.fresh()).backend, "tombstones");
      const root = await backend.commit(
        input({ "a.md": "A1\n", "b.md": "B1\n", "c.md": "C1\n", "d.md": "D1\n", "f.md": "F1\n", "img.png": PNG })
      );
      assertEqual(await backend.tombstones({ limit: 10 }), { tombstones: [], nextCursor: null });
      const edit = await backend.commit(input({ "a.md": "A2\n" }));
      const delA = await backend.commit(input({}, { deletePaths: ["a.md"], kind: "delete" }));
      const delPair = await backend.commit(input({}, { deletePaths: ["b.md", "img.png"], kind: "delete" }));
      // A rename removes its source, but the bytes live on: not a tombstone.
      await backend.commit(input({ "e.md": "D1\n" }, { deletePaths: ["d.md"], kind: "rename" }));
      // A removal by any other kind (a snapshot-replace seed) is not a delete.
      await backend.commit(input({}, { deletePaths: ["f.md"] }));
      // Deleted, then re-created: live again, so not listed.
      await backend.commit(input({}, { deletePaths: ["c.md"], kind: "delete" }));
      const recreate = await backend.commit(input({ "c.md": "C2\n" }));

      const all = await backend.tombstones({ limit: 10 });
      assert.equal(all.nextCursor, null);
      assert.equal(all.tombstones.length, 3);
      assertEqual(sortedStrings(all.tombstones.map((t) => t.path).slice(0, 2)), ["b.md", "img.png"]);
      const a = all.tombstones[2]!;
      const delAEntry = (await backend.log({ ref: delA, limit: 1 })).entries[0]!;
      assertEqual(a, {
        path: "a.md",
        deleteVersionId: delA,
        deletedAt: delAEntry.createdAt,
        deletedBy: { name: AUTHOR.name, email: AUTHOR.email },
        lastVersionId: edit,
        contentId: sha256Oids(h) ? sha256("A2\n") : a.contentId,
        bytes: 3,
        encoding: "text",
        endsLatestLife: true,
      });
      assert.equal(delAEntry.kind, "delete");
      const img = all.tombstones.find((t) => t.path === "img.png");
      assert.ok(img !== undefined);
      assertMatches(img, { deleteVersionId: delPair, lastVersionId: root, bytes: PNG.byteLength, encoding: "binary" });
      if (sha256Oids(h)) assert.equal(img.contentId, sha256(PNG));
      // The final bytes are readable at their version, and by their address where blobs are addressed.
      assert.ok(bytesEqual(await readAt(backend, a.lastVersionId, "a.md"), "A2\n"));
      assert.ok(bytesEqual(await readAt(backend, img.lastVersionId, "img.png"), PNG));
      if (h.capabilities.has("blob-address")) {
        assert.ok(bytesEqual(await need(backend, "readBlob").readBlob(img.contentId), PNG));
      }

      // Paged: one at a time, every row exactly once, newest delete first.
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 5; i++) {
        const page: TombstonePage = await backend.tombstones({ limit: 1, cursor });
        seen.push(...page.tombstones.map((t) => t.path));
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
      assert.equal(cursor, null);
      assertEqual(seen, all.tombstones.map((t) => t.path));

      // By path: a delete is found; a rename, a re-create, another kind and
      // a path that never was are not.
      assertEqual(
        (await backend.tombstones({ path: "a.md", limit: 1 })).tombstones.map((t) => t.deleteVersionId),
        [delA]
      );
      for (const path of ["d.md", "c.md", "f.md", "e.md", "never.md"]) {
        assertEqual(await backend.tombstones({ path, limit: 1 }), { tombstones: [], nextCursor: null }, path);
      }

      // Deleting the re-created path again lists it, at its new life's bytes.
      const delC = await backend.commit(input({}, { deletePaths: ["c.md"], kind: "delete" }));
      const [top] = (await backend.tombstones({ limit: 1 })).tombstones;
      assertMatches(top, { path: "c.md", deleteVersionId: delC, lastVersionId: recreate });
      if (sha256Oids(h)) assert.equal(top!.contentId, sha256("C2\n"));
      // …and re-creating a deleted path takes it off the list.
      await backend.commit(input({ "a.md": "A3\n" }));
      assertEqual((await backend.tombstones({ path: "a.md", limit: 1 })).tombstones, []);

      await assertRejectsWith(backend.tombstones({ limit: 1, cursor: "not-a-cursor" }), InvalidCursorError);
    },
  },
  {
    // Issue #1648 (spec §4.2): restore targets the NEWEST delete-kind
    // tombstone of a path; a later non-delete tombstone does not hide it,
    // and a delete already undone by a restore is not offered again.
    name: "E3: tombstones names a path's newest delete across later lives, renames and restores",
    suite: "lineage",
    async run(h) {
      const backend = need((await h.fresh()).backend, "tombstones");
      const one = (path: string) => backend.tombstones({ path, limit: 1 }).then((p) => p.tombstones);
      const restore = (path: string) => restoreDeleted(backend, path);

      // delete → re-create → delete again: the second life is what comes back.
      const life1 = await backend.commit(input({ "a.md": "LIFE-1\n" }));
      const del1 = await backend.commit(input({}, { deletePaths: ["a.md"], kind: "delete" }));
      const life2 = await backend.commit(input({ "a.md": "LIFE-2\n" }));
      const del2 = await backend.commit(input({}, { deletePaths: ["a.md"], kind: "delete" }));
      const aRows = await one("a.md");
      assertMatches(aRows, [{ deleteVersionId: del2, lastVersionId: life2, endsLatestLife: true }]);
      if (sha256Oids(h)) assert.equal(aRows[0]!.contentId, sha256("LIFE-2\n"));
      assert.equal(await readAt(backend, life1, "a.md"), "LIFE-1\n");
      assert.notEqual(del1, del2);

      // delete → re-create → rename away: the first life is still restorable.
      const b1 = await backend.commit(input({ "b.md": "B LIFE-1\n" }));
      const delB = await backend.commit(input({}, { deletePaths: ["b.md"], kind: "delete" }));
      await backend.commit(input({ "b.md": "B LIFE-2\n" }));
      await backend.commit(input({ "moved.md": "B LIFE-2\n" }, { deletePaths: ["b.md"], kind: "rename" }));
      // Still restorable, but the path's latest life ended by the rename.
      const bRows = await one("b.md");
      assertMatches(bRows, [{ deleteVersionId: delB, lastVersionId: b1, endsLatestLife: false }]);
      if (sha256Oids(h)) assert.equal(bRows[0]!.contentId, sha256("B LIFE-1\n"));
      const back = await restore("b.md");
      assert.equal(await readAt(backend, back, "b.md"), "B LIFE-1\n");
      assert.equal(await readAt(backend, back, "moved.md"), "B LIFE-2\n");
      assertEqual(await one("b.md"), []);
      // …and once that restored life is renamed away too, the delete is not
      // offered again: ANY later restore of it counts, not only the next life.
      await backend.commit(input({ "moved-again.md": "B LIFE-1\n" }, { deletePaths: ["b.md"], kind: "rename" }));
      assertEqual(await one("b.md"), []);

      // A rename away with no delete ever: not listed.
      await backend.commit(input({ "c.md": "C\n" }));
      await backend.commit(input({ "c2.md": "C\n" }, { deletePaths: ["c.md"], kind: "rename" }));
      assertEqual(await one("c.md"), []);

      // delete → restore → rename away: the delete was undone; not offered again.
      await backend.commit(input({ "d.md": "D\n" }));
      await backend.commit(input({}, { deletePaths: ["d.md"], kind: "delete" }));
      await restore("d.md");
      await backend.commit(input({ "d2.md": "D\n" }, { deletePaths: ["d.md"], kind: "rename" }));
      assertEqual(await one("d.md"), []);

      // …while delete → restore → delete again offers the newest delete.
      await backend.commit(input({ "e.md": "E\n" }));
      await backend.commit(input({}, { deletePaths: ["e.md"], kind: "delete" }));
      const eBack = await restore("e.md");
      const delE2 = await backend.commit(input({}, { deletePaths: ["e.md"], kind: "delete" }));
      assertMatches(await one("e.md"), [{ deleteVersionId: delE2, lastVersionId: eBack }]);

      // The whole list agrees with the per-path answers.
      const listed = sortedStrings((await backend.tombstones({ limit: 10 })).tombstones.map((t) => t.path));
      assertEqual(listed, ["a.md", "e.md"]);
    },
  },
  {
    // Issue #1648 (spec D10, D11): which versions a reader outside the
    // deleted-file set may read — follow the DOCUMENT through renames and
    // restores, not the path name.
    name: "E4: unreadableVersions and unreadablePathsAt follow each life through renames and restores",
    suite: "lineage",
    async run(h) {
      const backend = need((await h.fresh()).backend, "tombstones", "unreadableVersions", "unreadablePathsAt");
      const del = (path: string) => backend.commit(input({}, { deletePaths: [path], kind: "delete" }));
      const rename = (from: string, to: string, content: string) =>
        backend.commit(input({ [to]: content }, { deletePaths: [from], kind: "rename" }));
      const walled = (path: string, ids: string[]) => backend.unreadableVersions(path, ids);

      // Live, never moved: nothing walled. Never existed: nothing.
      const l1 = await backend.commit(input({ "live.md": "L\n" }));
      assertSameIds(await walled("live.md", [l1]), []);
      assertSameIds(await walled("never.md", [l1]), []);

      // A plain rename of a LIVE document: its old-path versions stay readable.
      const r1 = await backend.commit(input({ "r.md": "R\n" }));
      const rn = await rename("r.md", "r2.md", "R\n");
      assertSameIds(await walled("r.md", [r1, rn]), []);

      // Rename, then delete the new name: the old path's versions are walled too.
      const o1 = await backend.commit(input({ "old.md": "O\n" }));
      const on = await rename("old.md", "new.md", "O\n");
      const od = await del("new.md");
      assertSameIds(await walled("old.md", [o1, on]), [o1, on]);
      assertSameIds(await walled("new.md", [on, od]), [on, od]);

      // Two renames, then delete: every name walled.
      const c1 = await backend.commit(input({ "c1.md": "C\n" }));
      const c2 = await rename("c1.md", "c2.md", "C\n");
      const c3 = await rename("c2.md", "c3.md", "C\n");
      await del("c3.md");
      assertSameIds(await walled("c1.md", [c1]), [c1]);
      assertSameIds(await walled("c2.md", [c2]), [c2]);
      assertSameIds(await walled("c3.md", [c3]), [c3]);

      // Delete, restore, rename away: the restored life is live — nothing walled.
      const d1 = await backend.commit(input({ "d.md": "D\n" }));
      const dd = await del("d.md");
      const dr = await restoreDeleted(backend, "d.md");
      await rename("d.md", "d2.md", "D\n");
      assertSameIds(await walled("d.md", [d1, dd, dr]), []);

      // Delete, then a NEW life at the path: the earlier life walled, the new one not.
      const a1 = await backend.commit(input({ "a.md": "A\n" }));
      const ad = await del("a.md");
      const b1 = await backend.commit(input({ "a.md": "B\n" }));
      assertSameIds(await walled("a.md", [a1, ad, b1]), [a1, ad]);

      // A token naming nothing here is not in the set.
      assertSameIds(await walled("a.md", [unknownId(h)]), []);

      // The export rule: at a version before those deletes, the walled lives' paths.
      assert.equal((await backend.unreadablePathsAt(a1)).has("a.md"), true);
      assertEqual(sortedStrings(await backend.unreadablePathsAt(c3)), ["c3.md"]);
      assertEqual([...(await backend.unreadablePathsAt(b1))], []);
      // An unknown version is the typed miss.
      await assert.rejects(backend.unreadablePathsAt(unknownId(h)));
    },
  },
  {
    // Issue #1648 boundary B-3, B-4, B-1, B-5: a rename's destination is the
    // row with the moved bytes (one, or none followed); a restore after a
    // later re-create counts; `pathWall` classifies every version and token
    // in one answer; `renamedFrom` follows a document back through renames.
    name: "E5: rename destination by bytes, a restore after a re-create, pathWall and renamedFrom",
    suite: "lineage",
    async run(h) {
      const backend = need(
        (await h.fresh()).backend,
        "tombstones",
        "unreadableVersions",
        "unreadablePathsAt",
        "pathWall",
        "renamedFrom"
      );
      const del = (path: string) => backend.commit(input({}, { deletePaths: [path], kind: "delete" }));
      const walled = (path: string, ids: string[]) => backend.unreadableVersions(path, ids);

      // B-3: a rename-kind commit that ALSO created an unrelated file.
      // Deleting the real destination walls the old path — the unrelated
      // file does not keep it readable.
      const m1 = await backend.commit(input({ "m.md": "M secret\n" }));
      const mr = await backend.commit(
        input({ "m2.md": "M secret\n", "other.md": "Unrelated\n" }, { deletePaths: ["m.md"], kind: "rename" })
      );
      await del("m2.md");
      assertSameIds(await walled("m.md", [m1, mr]), [m1, mr]);

      // B-3: two rows with the moved bytes — no one destination, fail closed
      // even though both are live.
      const t1 = await backend.commit(input({ "t.md": "Twin\n" }));
      await backend.commit(input({ "t2.md": "Twin\n", "t3.md": "Twin\n" }, { deletePaths: ["t.md"], kind: "rename" }));
      assertSameIds(await walled("t.md", [t1]), [t1]);

      // A plain rename with an unrelated file beside it, destination live: readable.
      const p1 = await backend.commit(input({ "p.md": "P\n" }));
      await backend.commit(input({ "p2.md": "P\n", "q.md": "Q\n" }, { deletePaths: ["p.md"], kind: "rename" }));
      assertSameIds(await walled("p.md", [p1]), []);

      // B-4: delete x, re-create x, rename it away, restore x — the restore
      // is not the NEXT life, and still counts.
      const x1 = await backend.commit(input({ "x.md": "X one\n" }));
      const xd = await del("x.md");
      const x2 = await backend.commit(input({ "x.md": "X two\n" }));
      await backend.commit(input({ "y.md": "X two\n" }, { deletePaths: ["x.md"], kind: "rename" }));
      const xr = await restoreDeleted(backend, "x.md");
      assertSameIds(await walled("x.md", [x1, xd, x2, xr]), []);
      assert.equal((await backend.unreadablePathsAt(x1)).has("x.md"), false);

      // pathWall: every version of every life, each token classified.
      const g1 = await backend.commit(input({ "g.md": "G1\n" }));
      const g2 = await backend.commit(input({ "g.md": "G2\n" }));
      const gd = await del("g.md");
      const gap = await backend.commit(input({ "elsewhere.md": "E\n" }));
      const h1 = await backend.commit(input({ "g.md": "H1\n" }));
      const nothing = unknownId(h);
      const wall = await backend.pathWall("g.md", [g1, gd, gap, h1, "main", nothing]);
      const byId = new Map(wall.versions.map((v) => [v.id, v.readable]));
      assert.equal(byId.size, 4);
      assertSameIds(byId.keys(), [g1, g2, gd, h1]);
      assertEqual([byId.get(g1), byId.get(g2), byId.get(gd), byId.get(h1)], [false, false, false, true]);
      assertEqual(Object.fromEntries(wall.tokens), {
        [g1]: "walled",
        [gd]: "walled",
        [gap]: "gap",
        [h1]: "readable",
        main: "unresolved",
        [nothing]: "unresolved",
      });
      const never = await backend.pathWall("never.md", [g1]);
      assertEqual(never.versions, []);
      assertEqual(Object.fromEntries(never.tokens), { [g1]: "gap" });

      // renamedFrom: back through each rename, nearest first.
      await backend.commit(input({ "r1.md": "R\n" }));
      await backend.commit(input({ "r2.md": "R\n" }, { deletePaths: ["r1.md"], kind: "rename" }));
      await backend.commit(input({ "r2.md": "R edited\n" }));
      await backend.commit(input({ "r3.md": "R edited\n" }, { deletePaths: ["r2.md"], kind: "rename" }));
      const back = await backend.renamedFrom("r3.md");
      assertEqual(back.map((b) => b.path), ["r2.md", "r1.md"]);
      assert.ok(back.every((b) => Number.isFinite(Date.parse(b.endedAt))));
      assertEqual(await backend.renamedFrom("r1.md"), []);
      assertEqual(await backend.renamedFrom("g.md"), []);
      // The unrelated file a batched rename created was not renamed from anything.
      assertEqual(await backend.renamedFrom("other.md"), []);
    },
  },
  {
    name: "F: a rename in one commit diffs as added + deleted",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      await backend.commit(input({ "a.md": "A1\n" }));
      const prev = await backend.commit(input({ "a.md": "same" }));
      const ren = await backend.commit(input({ "new.md": "same" }, { deletePaths: ["a.md"], kind: "rename" }));
      assertEqual(byPath(await backend.diff(prev, ren)), [
        { path: "a.md", status: "deleted" },
        { path: "new.md", status: "added" },
      ]);
      assertEqual(await backend.snapshot("main"), { "new.md": "same" });
    },
  },
  {
    name: "F-blob-address: a renamed file keeps its oid",
    suite: "blob-address",
    async run(h) {
      const backend = need((await h.fresh()).backend, "pathOidAt");
      const prev = await backend.commit(input({ "a.md": "same" }));
      const ren = await backend.commit(input({ "new.md": "same" }, { deletePaths: ["a.md"], kind: "rename" }));
      const oid = await backend.pathOidAt(ren, "new.md");
      assert.ok(oid !== null);
      assert.equal(oid, await backend.pathOidAt(prev, "a.md"));
      if (sha256Oids(h)) assert.equal(oid, sha256("same"));
    },
  },
  {
    name: "G: rewriting unchanged bytes moves the head; an empty commit is still a commit",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      await backend.commit(input({ "a.md": "A1\n" }));
      const prev = await backend.commit(input({ "a.md": "A2\n" }));
      const same = await backend.commit(input({ "a.md": "A2\n" }));
      assert.notEqual(same, prev);
      assert.equal(await backend.head(), same);
      assert.equal(await backend.parentOf(same), prev);
      assertEqual(await backend.diff(prev, same), []);
      const empty = await backend.commit(input({}));
      assert.equal(await backend.head(), empty);
      assert.equal(await backend.parentOf(empty), same);
      assertEqual(await backend.snapshot(empty), { "a.md": "A2\n" });
      assert.equal((await backend.log()).entries.length, 4);
    },
  },
  {
    name: "G-version-index: rewriting unchanged bytes adds no version",
    suite: "version-index",
    async run(h) {
      const backend = need((await h.fresh()).backend, "versionsOf");
      const root = await backend.commit(input({ "a.md": "A1\n" }));
      const prev = await backend.commit(input({ "a.md": "A2\n" }));
      const historyBefore = await backend.versionsOf({ path: "a.md", from: prev, inclusive: true, limit: 10 });
      const same = await backend.commit(input({ "a.md": "A2\n" }));
      assertEqual(await backend.versionsOf({ path: "a.md", from: same, inclusive: true, limit: 10 }), historyBefore);
      assertEqual(historyBefore?.versions.map((v) => v.id), [prev, root]);
    },
  },
  {
    name: "H: write + delete of the same path in one commit is a plain overwrite",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const c1 = await backend.commit(input({ "x.md": "1" }));
      const c2 = await backend.commit(input({ "x.md": "2" }, { deletePaths: ["x.md"] }));
      assert.equal(await readAt(backend, "main", "x.md"), "2");
      assert.equal(await readAt(backend, c1, "x.md"), "1");
      assertEqual(await backend.diff(c1, c2), [{ path: "x.md", status: "modified" }]);
      const c3 = await backend.commit(input({ "x.md": "2" }, { deletePaths: ["x.md"] }));
      assert.equal(await backend.head(), c3);
      assertEqual(await backend.diff(c2, c3), []);
    },
  },
  {
    name: "H-version-index: an overwrite in one commit is one version, and a same-bytes overwrite none",
    suite: "version-index",
    async run(h) {
      const backend = need((await h.fresh()).backend, "versionsOf");
      const c1 = await backend.commit(input({ "x.md": "1" }));
      const c2 = await backend.commit(input({ "x.md": "2" }, { deletePaths: ["x.md"] }));
      const both = {
        versions: [
          { id: c2, parentId: c1 },
          { id: c1, parentId: null },
        ],
        exhausted: true,
      };
      assertEqual(await backend.versionsOf({ path: "x.md", from: c2, inclusive: true, limit: 10 }), both);
      const c3 = await backend.commit(input({ "x.md": "2" }, { deletePaths: ["x.md"] }));
      assertEqual(await backend.versionsOf({ path: "x.md", from: c3, inclusive: true, limit: 10 }), both);
    },
  },
  {
    name: "H2: a root-level document named like an Object.prototype key is still deletable",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const names = ["constructor", "toString", "hasOwnProperty", "plain"];
      await backend.commit(input(Object.fromEntries(names.map((n) => [n, "v"]))));
      for (const path of names) assert.equal(await readAt(backend, "main", path), "v", path);
      await backend.commit(input({}, { deletePaths: names }));
      for (const path of names) assert.equal(await readAt(backend, "main", path), null, path);
    },
  },
  {
    name: "I: expectedHead is a compare-and-set on the tip",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const root = await backend.commit(input({ "a.md": "A1\n" }, { expectedHead: null }));
      const c2 = await backend.commit(input({ "a.md": "A2\n" }, { expectedHead: root }));
      await assertCode(backend.commit(input({ "a.md": "A3\n" }, { expectedHead: root })), "head_moved");
      await assertCode(backend.commit(input({ "a.md": "A3\n" }, { expectedHead: null })), "head_moved");
      assert.equal(await backend.head(), c2);
      assert.equal((await backend.log()).entries.length, 2);
      assert.equal(await readAt(backend, "main", "a.md"), "A2\n");
    },
  },
  {
    name: "I2: expectedDocuments is a per-document compare-and-set on sha256 of the bytes",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const bom = "﻿" + "leading byte-order mark\n";
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
      await backend.commit(input({ "a.md": "A1\n", "bom.md": bom, "img.png": png }));
      const c2 = await backend.commit(
        input(
          { "a.md": "A2\n", "bom.md": `${bom}more\n`, "img.png": new Uint8Array([1, 2]) },
          { expectedDocuments: { "a.md": sha256("A1\n"), "bom.md": sha256(bom), "img.png": sha256(png) } }
        )
      );
      assert.equal(await backend.head(), c2);
      // Another document moving never refuses this one.
      await backend.commit(input({ "a.md": "A3\n" }));
      await backend.commit(input({ "b.md": "B1\n" }, { expectedDocuments: { "b.md": null } }));
      const tipBefore = await backend.head();
      const refused = backend.commit(
        input({ "a.md": "A4\n", "new.md": "N\n" }, { expectedDocuments: { "a.md": sha256("A2\n") } })
      );
      await assert.rejects(refused, (err: unknown) => {
        assert.ok(err instanceof DocumentMovedError, `expected DocumentMovedError, got ${String(err)}`);
        assertMatches(err, { code: "document_moved", paths: ["a.md"] });
        return true;
      });
      await assertCode(backend.commit(input({ "b.md": "B2\n" }, { expectedDocuments: { "b.md": null } })), "document_moved");
      assert.equal(await backend.head(), tipBefore);
      await backend.commit(input({}, { deletePaths: ["b.md"] }));
      await assertCode(
        backend.commit(input({}, { deletePaths: ["b.md"], expectedDocuments: { "b.md": sha256("B1\n") } })),
        "document_moved"
      );
      assert.equal(await readAt(backend, "main", "new.md"), null);
      assert.equal(await readAt(backend, "main", "a.md"), "A3\n");
      await backend.commit(input({ "b.md": "B3\n" }, { expectedDocuments: { "b.md": null } }));
      assert.equal(await readAt(backend, "main", "b.md"), "B3\n");
      await assertCode(
        backend.commit(input({ "b.md": "B4\n" }, { expectedHead: c2, expectedDocuments: { "b.md": sha256("B3\n") } })),
        "head_moved"
      );
    },
  },
  {
    name: "J: refuses other refs and bad paths",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const tip = await backend.commit(input({ "a.md": "A1\n" }));
      await assert.rejects(backend.commit(input({ "a.md": "x" }, { ref: "feature" })));
      await assert.rejects(backend.commit(input({ "../x.md": "x" })), /invalid path/);
      await assert.rejects(backend.commit(input({ "/abs.md": "x" })), /invalid path/);
      await assert.rejects(backend.commit(input({}, { deletePaths: ["a/../b.md"] })), /invalid path/);
      assert.equal(await backend.head(), tip);
      const next = await backend.commit(input({ "a.md": "A2\n" }, { ref: "main" }));
      assert.match(next, idPattern(h));
      assert.equal(await backend.head(), next);
    },
  },
  {
    name: "J2: a folder replaced by a file, in one commit or a later one (ported from the git suite, #553)",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      await backend.commit(input({ "doc.md": "d\n", "a.md/x.md": "x\n", "b.md/sub/y.md": "y\n" }));
      const t1 = await backend.commit(input({ "a.md": "file\n" }, { deletePaths: ["a.md/x.md"] }));
      assertEqual(await backend.snapshot(t1), { "doc.md": "d\n", "a.md": "file\n", "b.md/sub/y.md": "y\n" });
      await backend.commit(input({}, { deletePaths: ["b.md/sub/y.md"] }));
      const t3 = await backend.commit(input({ "b.md": "file\n" }));
      assertEqual(await backend.snapshot(t3), { "doc.md": "d\n", "a.md": "file\n", "b.md": "file\n" });
    },
  },
  {
    name: "J3: ancestorWithin answers false for an unknown candidate, an unresolvable tip and a zero limit (ported from the git suite, #504)",
    suite: "ancestry",
    async run(h) {
      const backend = need((await h.fresh()).backend, "ancestorWithin");
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) ids.push(await backend.commit(input({ "a.md": `A${i}\n` })));
      const tip = ids[5]!;
      assert.equal(await backend.ancestorWithin(tip, "f".repeat(40), 1000), false);
      assert.equal(await backend.ancestorWithin(tip, unknownId(h), 1000), false);
      assert.equal(await backend.ancestorWithin(tip, ids[0]!, 6), true);
      assert.equal(await backend.ancestorWithin(tip, ids[0]!, 5), false);
      assert.equal(await backend.ancestorWithin("e".repeat(40), ids[0]!, 1000), false);
      assert.equal(await backend.ancestorWithin(tip, tip, 0), false);
      assert.equal(await backend.ancestorWithin(tip, tip, 1), true);
    },
  },
  {
    name: "L2-resolve-token: resolveVersionToken answers an own id with itself and anything else with null",
    suite: "resolve-token",
    async run(h) {
      const { backend: raw, scope } = await h.fresh();
      const backend = need(raw, "resolveVersionToken");
      const root = await backend.commit(input({ "a.md": "A1\n" }));
      const c2 = await backend.commit(input({ "a.md": "A2\n" }));
      assert.equal(await backend.resolveVersionToken(root), root);
      assert.equal(await backend.resolveVersionToken(c2), c2);
      assert.equal(await backend.resolveVersionToken(unknownId(h)), null);
      assert.equal(await backend.resolveVersionToken("main"), null);
      assert.equal(await backend.resolveVersionToken("HEAD"), null);
      assert.equal(await backend.resolveVersionToken(""), null);
      assert.equal(await backend.resolveVersionToken("bad\u0000token"), null);
      const other = need(await sibling(h, scope), "resolveVersionToken");
      assert.equal(await other.resolveVersionToken(root), null);
    },
  },
  {
    name: "L2-alias: resolveVersionToken canonicalises a recorded alias to its commit, in its own workspace only",
    suite: "alias",
    async run(h) {
      assert.ok(h.addAlias !== undefined, "the alias capability needs harness.addAlias");
      const { backend: raw, scope, workspaceId } = await h.fresh();
      const backend = need(raw, "resolveVersionToken");
      const root = await backend.commit(input({ "a.md": "A1\n" }));
      await backend.commit(input({ "a.md": "A2\n" }));
      const oid = "89abcdef0123456789abcdef0123456789abcdef";
      await h.addAlias(scope, workspaceId, oid, root);
      assert.equal(await backend.resolveVersionToken(oid), root);
      assert.equal(await readAt(backend, oid, "a.md"), "A1\n");
      assert.equal(await backend.resolveVersionToken(oid.toUpperCase()), null);
      assert.equal(await backend.resolveVersionToken("f".repeat(40)), null);
      const other = need(await sibling(h, scope), "resolveVersionToken");
      assert.equal(await other.resolveVersionToken(oid), null);
    },
  },
  {
    name: "M: workspaces are isolated — ids do not resolve across them, in one scope or across scopes",
    suite: "core",
    async run(h) {
      const { scope, backend: b1 } = await h.fresh();
      const b2 = await sibling(h, scope);
      const b3 = (await h.fresh()).backend;
      const id1 = await b1.commit(input({ "a.md": "shared bytes\n" }));
      assert.equal(await b2.head(), null);
      assert.equal(await b2.head(id1), null);
      await assertCode(b2.snapshot(id1), "NotFoundError");
      await assertCode(readAt(b2, id1, "a.md"), "NotFoundError");
      assert.equal(await b2.parentOf(id1), null);
      await assertRejectsWith(b2.log({ cursor: id1 }), InvalidCursorError);
      const id2 = await b2.commit(input({ "a.md": "other\n" }));
      assert.equal(await b1.head(), id1);
      assert.equal(await b2.head(), id2);
      const id3 = await b3.commit(input({ "a.md": "shared bytes\n" }));
      await assertCode(b3.snapshot(id1), "NotFoundError");
      await assertCode(b1.snapshot(id3), "NotFoundError");
      assert.equal(await readAt(b3, "main", "a.md"), "shared bytes\n");
      assert.equal(await readAt(b1, "main", "a.md"), "shared bytes\n");
    },
  },
  {
    name: "M-version-index: the version index does not answer for another workspace's ids",
    suite: "version-index",
    async run(h) {
      const { scope, backend: b1 } = await h.fresh();
      const b2 = need(await sibling(h, scope), "versionsOf");
      const id1 = await b1.commit(input({ "a.md": "shared bytes\n" }));
      assert.equal(await b2.versionsOf({ path: "a.md", from: id1, inclusive: true, limit: 10 }), null);
    },
  },
  {
    name: "O: diff answers added/modified/deleted for parent/child and for non-adjacent commits",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      const root = await backend.commit(input({ "a.md": "A1\n", "b.md": "B1\n", "c.md": "C1\n" }));
      const c2 = await backend.commit(
        input({ "a.md": "A2\n", "d.md": "D1\n", "c.md": "C1\n" }, { deletePaths: ["b.md"] })
      );
      assertEqual(byPath(await backend.diff(root, c2)), [
        { path: "a.md", status: "modified" },
        { path: "b.md", status: "deleted" },
        { path: "d.md", status: "added" },
      ]);
      assertEqual(byPath(await backend.diff(c2, root)), [
        { path: "a.md", status: "modified" },
        { path: "b.md", status: "added" },
        { path: "d.md", status: "deleted" },
      ]);
      const c3 = await backend.commit(input({ "b.md": "B2\n", "c.md": "C2\n" }));
      assertEqual(byPath(await backend.diff(c2, c3)), [
        { path: "b.md", status: "added" },
        { path: "c.md", status: "modified" },
      ]);
      const wide = [
        { path: "a.md", status: "modified" },
        { path: "b.md", status: "modified" },
        { path: "c.md", status: "modified" },
      ];
      assertEqual(byPath(await backend.diff(root, c3)), [...wide, { path: "d.md", status: "added" }]);
      assertEqual(byPath(await backend.diff(c3, root)), [...wide, { path: "d.md", status: "deleted" }]);
      assertEqual(await backend.diff("main", c3), []);
      assertEqual(byPath(await backend.diff(root, "main")), byPath(await backend.diff(root, c3)));
    },
  },
  {
    name: "P: HEAD names the tip, and a token no commit can have is a typed miss",
    suite: "core",
    async run(h) {
      const { backend } = await h.fresh();
      assert.equal(await backend.head("HEAD"), null);
      const root = await backend.commit(input({ "a.md": "A1\n" }));
      assert.equal(await backend.head("HEAD"), root);
      assert.equal(await readAt(backend, "HEAD", "a.md"), "A1\n");
      const nul = `a${String.fromCharCode(0)}b`;
      await assertCode(readAt(backend, nul, "a.md"), "NotFoundError");
      await assertCode(backend.snapshot(nul), "NotFoundError");
      assert.equal(await backend.head(nul), null);
      await assertCode(readAt(backend, "not-a-commit", "a.md"), "NotFoundError");
      await assertRejectsWith(backend.log({ cursor: nul }), InvalidCursorError);
    },
  },
  {
    name: "Q: a staged commit reads back byte-identical and records what a files commit records",
    suite: "stage-blob",
    async run(h) {
      const { scope, backend: raw } = await h.fresh();
      const backend = need(raw, "stageBlob");
      const text = "# Plan\n\nStaged text, multi-byte — verbatim.\n";
      const bom = String.fromCharCode(0xfeff) + "# Bom\n\nKeeps its mark.\n";
      const docx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0xff, 0xfe, 0x80, 0x00]);
      const staged = {
        "plan.md": await backend.stageBlob(text),
        "bom.md": await backend.stageBlob(bom),
        "f.docx": await backend.stageBlob(docx),
        "img.png": await backend.stageBlob(PNG),
      };
      assert.equal(await backend.head(), null);
      assertMatches(staged["plan.md"], { bytes: Buffer.byteLength(text), encoding: "text" });
      assertMatches(staged["f.docx"], { bytes: docx.byteLength, encoding: "binary" });
      assert.equal(staged["img.png"].encoding, "binary");
      if (sha256Oids(h)) {
        assert.equal(staged["plan.md"].oid, sha256(text));
        assert.equal(staged["f.docx"].oid, sha256(docx));
      }
      const id = await backend.commit(input({}, { staged, kind: "import" }));
      assert.equal(await backend.head(), id);
      const originals: Record<string, FileContent> = { "plan.md": text, "bom.md": bom, "f.docx": docx, "img.png": PNG };
      for (const [path, original] of Object.entries(originals)) {
        assert.ok(bytesEqual(await readAt(backend, id, path), original), path);
      }
      if (h.capabilities.has("blob-address")) {
        const twin = need(await sibling(h, scope), "blobEntries");
        await twin.commit(input(originals));
        assertEqual(await need(backend, "blobEntries").blobEntries("main"), await twin.blobEntries("main"));
      }
      const index = h.capabilities.has("version-index") ? need(backend, "versionsOf") : null;
      const before = await index?.versionsOf({ path: "plan.md", from: id, inclusive: true, limit: 10 });
      const again = await backend.commit(input({}, { staged: { "plan.md": await backend.stageBlob(text) } }));
      assert.equal(await backend.head(), again);
      assertEqual(await backend.diff(id, again), []);
      if (index !== null) {
        assertEqual(await index.versionsOf({ path: "plan.md", from: again, inclusive: true, limit: 10 }), before);
      }
      const next = "# Plan\n\nv2\n";
      await backend.commit(input({}, { staged: { "plan.md": await backend.stageBlob(next) }, deletePaths: ["plan.md"] }));
      assert.equal(await readAt(backend, "main", "plan.md"), next);
    },
  },
  {
    name: "Q2: a staged blob the workspace does not hold, or a path both written and staged, is refused",
    suite: "stage-blob",
    async run(h) {
      const backend = need((await h.fresh()).backend, "stageBlob");
      const root = await backend.commit(input({ "a.md": "A\n" }));
      const unheld = { oid: sha256("never staged\n"), bytes: 13, encoding: "text" as const };
      await assert.rejects(backend.commit(input({}, { staged: { "x.md": unheld } })), "an unheld blob is refused");
      const other = need((await h.fresh()).backend, "stageBlob");
      const foreign = await other.stageBlob("foreign bytes\n");
      await assert.rejects(
        backend.commit(input({ "b.md": "B\n" }, { staged: { "x.md": foreign } })),
        "another workspace's blob is refused"
      );
      const mine = await backend.stageBlob("mine\n");
      await assert.rejects(
        backend.commit(input({ "x.md": "mine\n" }, { staged: { "x.md": mine } })),
        "a path both written and staged is refused"
      );
      assert.equal(await backend.head(), root);
      assert.equal(await readAt(backend, "main", "b.md"), null);
      assert.equal(await readAt(backend, "main", "x.md"), null);
    },
  },
];

/** Core cases plus every case whose suite is in `capabilities`. */
export function backendContractCases(capabilities: ReadonlySet<BackendCapability>): BackendContractCase[] {
  return CASES.filter((c) => c.suite === "core" || capabilities.has(c.suite));
}
