// Phase 3 portability (p3-interfaces §13): the seed workspace every cross-store
// round trip starts from, and the helpers that compare two stores' tips.
//
// The seed is built ONLY through DocStore calls on the source store — the
// same doors a person or an agent uses — so what travels is what a real
// workspace holds: markers written by the marker doors, a reply, an approval,
// a binary asset, a deleted document and a document saved three times.
//
// "Byte-identical" (§13): B's tip snapshot filtered by `isWorkspaceExportPath`,
// sorted by path, equals A's (path and bytes, markers included).

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { expect } from "vitest";
import type { VersionBackend, VersionEntry } from "@draftmesh/engine/version/backend";
import type { DocPrincipal, DocStore, ImportFilesResult, TextReadResult } from "@draftmesh/engine/docs/doc-store";
import type { Annotation } from "@draftmesh/contracts";
import {
  isWorkspaceExportPath,
  openWorkspaceArchive,
  planWorkspaceArchive,
  writeWorkspaceArchive,
} from "@draftmesh/engine/export/workspace-archive";
import type { WorkspaceExportManifest } from "@draftmesh/engine/export/workspace-archive";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import type { OpenedStore, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import { openFsStore } from "@draftmesh/store-fs";
import { createFakeS3ObjectClient, openS3StoreWithClient } from "@draftmesh/store-s3";
import { openGitHubStoreWithApi } from "@draftmesh/store-github";
import { createFakeGitHubApi } from "@draftmesh/store-github/fake-github-api";

export const PRINCIPAL: DocPrincipal = {
  principalId: "p-portability",
  displayName: "Portability Tester",
  email: null,
  principalKind: "user",
};

export const MAX_DOCUMENT_BYTES = 1_000_000;
/** Ceiling for the zip in these tests: far above the seed, far below anything that matters. */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** One DocStore over `backend`, configured as the shared store contract configures it. */
export function docStoreFor(backend: VersionBackend, workspaceId: string, tombstones: boolean): DocStore {
  return createBackendDocStore({
    backend,
    maxDocumentBytes: MAX_DOCUMENT_BYTES,
    workspaceId,
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Portability Tester", email: "portability@draftmesh.internal" },
    documentDeletedReason: tombstones,
  });
}

/** A PNG the sniffer accepts (signature + a 1x1 IHDR), then bytes with 0x00 and 0xff in them. */
export const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
  0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  0xff, 0x00, 0xff, 0xfe, 0x00,
]);

const BOM = "﻿";

/** The paths the seed leaves at the tip, sorted (UTF-16 code-unit order). */
export const SEED_PATHS: readonly string[] = [
  "README.md",
  "bom.md",
  "crlf.md",
  "deep/a/b/c/d.md",
  "empty.md",
  "img/pic.png",
  "notes/decision.md",
  "notes/plan.md",
  "page.html",
  "thrice.md",
  "unicode/café ☕.md",
].slice().sort(byCodeUnit);

export const DELETED_PATH = "gone.md";

export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function readText(store: DocStore, path: string): Promise<TextReadResult> {
  const value = unwrap(await store.read(path), `read ${path}`);
  if (value.encoding !== "text") throw new Error(`read ${path}: expected a text read`);
  return value;
}

async function create(store: DocStore, path: string, content: string): Promise<string> {
  return unwrap(await store.save(path, { content, baseVersionId: "" }, PRINCIPAL), `create ${path}`).versionId;
}

/**
 * Seed `store` (an empty workspace) through DocStore calls alone. Returns the
 * ids of the markers on `notes/plan.md` so a caller can assert they travel.
 */
export async function seedWorkspace(store: DocStore): Promise<void> {
  await create(store, "README.md", "# Portable\n\nA workspace that moves between stores.\n");

  // notes/plan.md: a comment with a reply, and a suggestion.
  let plan = await create(store, "notes/plan.md", "# Plan\n\nShip the export first.\n\nThen the import, which is longer.\n");
  const comment = unwrap(
    await store.addMarker(
      "notes/plan.md",
      {
        baseVersionId: plan,
        type: "comment",
        anchor: { quote: "Ship the export first.", spliceByteOffset: 0 },
        payload: { text: "Is this still the order?" },
      },
      PRINCIPAL
    ),
    "comment"
  );
  plan = comment.versionId;
  const replied = unwrap(
    await store.patchMarker(
      "notes/plan.md",
      comment.marker.id,
      { baseVersionId: plan, addReply: { text: "Yes — export, then import." } },
      PRINCIPAL
    ),
    "reply"
  );
  plan = replied.versionId;
  unwrap(
    await store.addMarker(
      "notes/plan.md",
      {
        baseVersionId: plan,
        type: "suggestion",
        anchor: { quote: "which is longer", spliceByteOffset: 0 },
        payload: { op: "replace", replacement: "which is shorter" },
      },
      PRINCIPAL
    ),
    "suggestion"
  );

  // notes/decision.md: an approval.
  const decision = await create(store, "notes/decision.md", "# Decision\n\nWe keep the zip tip-only.\n");
  unwrap(
    await store.recordApproval("notes/decision.md", { decision: "approved", note: "Agreed.", baseVersionId: decision }, PRINCIPAL),
    "approval"
  );

  await create(store, "deep/a/b/c/d.md", "# Deep\n\nFour folders down.\n");
  await create(store, "unicode/café ☕.md", "# Café ☕\n\nÜnïcödé — 日本語 — 🎉\n");
  await create(store, "crlf.md", "# CRLF\r\n\r\nWindows line endings.\r\n");
  await create(store, "bom.md", `${BOM}# BOM\n\nStarts with a byte-order mark.\n`);
  await create(store, "empty.md", "");
  await create(store, "page.html", "<!doctype html>\n<html><body><h1>Page</h1><p>Plain HTML.</p></body></html>\n");
  unwrap(
    await store.save("img/pic.png", { contentBase64: Buffer.from(PNG).toString("base64"), baseVersionId: "" }, PRINCIPAL),
    "png"
  );

  // Created, then deleted: must not travel.
  const gone = await create(store, DELETED_PATH, "# Gone\n\nThis document is deleted.\n");
  if (store.remove === undefined) throw new Error("seed: the DocStore has no remove");
  unwrap(await store.remove(DELETED_PATH, gone), "remove");

  // Saved three times: only the tip travels.
  let thrice = await create(store, "thrice.md", "# Thrice\n\nFirst.\n");
  thrice = unwrap(await store.save("thrice.md", { content: "# Thrice\n\nSecond.\n", baseVersionId: thrice }, PRINCIPAL), "save 2").versionId;
  unwrap(await store.save("thrice.md", { content: "# Thrice\n\nThird.\n", baseVersionId: thrice }, PRINCIPAL), "save 3");
}

export type TipEntry = [path: string, sha256: string, bytes: Uint8Array];

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? new Uint8Array(Buffer.from(content, "utf8")) : new Uint8Array(content);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The tip (`exportSnapshot(null)`) filtered by `isWorkspaceExportPath`, sorted, as [path, sha256, bytes]. */
export async function tipEntries(store: DocStore): Promise<{ versionId: string; entries: TipEntry[] }> {
  if (store.exportSnapshot === undefined) throw new Error("tipEntries: the DocStore has no exportSnapshot");
  const snapshot = unwrap(await store.exportSnapshot(null), "exportSnapshot");
  const paths = snapshot.files.map((f) => f.path).filter(isWorkspaceExportPath).sort(byCodeUnit);
  const entries: TipEntry[] = [];
  for (const path of paths) {
    const bytes = toBytes(await snapshot.read(path));
    entries.push([path, sha256Hex(bytes), bytes]);
  }
  return { versionId: snapshot.versionId, entries };
}

/**
 * null when `actual` equals `expected` (paths and bytes); otherwise a message
 * naming the first differing path and, for a shared path, the first differing
 * byte offset.
 */
export function firstDifference(expected: readonly TipEntry[], actual: readonly TipEntry[]): string | null {
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i++) {
    const e = expected[i];
    const a = actual[i];
    if (e === undefined) return `extra path in target: ${JSON.stringify(a![0])}`;
    if (a === undefined) return `missing path in target: ${JSON.stringify(e[0])}`;
    if (e[0] !== a[0]) return `path #${i} differs: expected ${JSON.stringify(e[0])}, got ${JSON.stringify(a[0])}`;
    if (e[1] === a[1]) continue;
    const eb = e[2];
    const ab = a[2];
    let at = 0;
    while (at < eb.length && at < ab.length && eb[at] === ab[at]) at++;
    return (
      `bytes of ${JSON.stringify(e[0])} differ at offset ${at} ` +
      `(expected ${eb.length} bytes, byte ${eb[at] ?? "EOF"}; got ${ab.length} bytes, byte ${ab[at] ?? "EOF"})`
    );
  }
  return null;
}

export interface ArchiveIdentity {
  workspaceId: string;
  workspaceName: string;
  exportedAt?: string;
}

/** The workspace zip of `store`'s tip, written by `writeWorkspaceArchive` exactly as the export route plans it. */
export async function exportZip(
  store: DocStore,
  identity: ArchiveIdentity
): Promise<{ bytes: Uint8Array; manifest: WorkspaceExportManifest; skipped: number }> {
  if (store.exportSnapshot === undefined) throw new Error("exportZip: the DocStore has no exportSnapshot");
  const snapshot = unwrap(await store.exportSnapshot(null), "exportSnapshot");
  const id = {
    workspaceId: identity.workspaceId,
    workspaceName: identity.workspaceName,
    versionId: snapshot.versionId,
    exportedAt: identity.exportedAt ?? new Date().toISOString(),
  };
  const plan = planWorkspaceArchive({ files: snapshot.files, ...id });
  const chunks: Uint8Array[] = [];
  const written = await writeWorkspaceArchive({
    ...id,
    files: plan.files,
    read: (path) => snapshot.read(path),
    write: (chunk) => {
      chunks.push(new Uint8Array(chunk));
    },
    maxContentBytes: MAX_ARCHIVE_BYTES,
  });
  return { bytes: new Uint8Array(Buffer.concat(chunks)), manifest: written.manifest, skipped: plan.skipped.length };
}

/** An in-memory `ArchiveByteSource`. */
function byteSource(bytes: Uint8Array) {
  return {
    size: bytes.byteLength,
    read: async (position: number, length: number) => bytes.subarray(position, Math.min(bytes.byteLength, position + length)),
  };
}

/** `openWorkspaceArchive` the zip, then `importFiles` every admitted entry, as the import route does. */
export async function importZip(
  store: DocStore,
  bytes: Uint8Array,
  principal: DocPrincipal = PRINCIPAL
): Promise<{ result: ImportFilesResult; manifest: WorkspaceExportManifest | null; corrupt: string[]; archiveSkipped: string[] }> {
  if (store.importFiles === undefined) throw new Error("importZip: the DocStore has no importFiles");
  const opened = await openWorkspaceArchive(byteSource(bytes), {
    maxEntryBytes: () => MAX_DOCUMENT_BYTES,
    maxTotalBytes: MAX_ARCHIVE_BYTES,
  });
  if (!opened.ok) throw new Error(`openWorkspaceArchive: ${opened.error} (${opened.detail})`);
  const archive = opened.value;
  const corrupt: string[] = [];
  const files = archive.files.map((f) => ({
    path: f.path,
    bytes: f.bytes,
    read: async (): Promise<Uint8Array | null> => {
      const data = await archive.read(f.path);
      if (data === null) corrupt.push(f.path);
      return data;
    },
  }));
  const message =
    archive.manifest === null
      ? `import: ${files.length} file(s) from an archive`
      : `import: ${files.length} file(s) from workspace ${archive.manifest.workspaceId} at version ${archive.manifest.versionId}`;
  const result = unwrap(await store.importFiles({ files, message }, principal), "importFiles");
  return { result, manifest: archive.manifest, corrupt, archiveSkipped: archive.skipped.map((s) => s.path) };
}

/** Every version id on the backend's log, newest first (paged to the end). */
export async function logEntries(backend: VersionBackend): Promise<VersionEntry[]> {
  const out: VersionEntry[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await backend.log({ limit: 200, cursor });
    out.push(...page.entries);
    if (page.nextCursor === null || page.entries.length === 0) return out;
    cursor = page.nextCursor;
  }
}

/** The markers the DocStore reads on `path`, sorted by id (response-only position fields kept: the bytes are identical). */
export async function markersOf(store: DocStore, path: string): Promise<Annotation[]> {
  const read = await readText(store, path);
  return [...read.markers].sort((a, b) => byCodeUnit(a.id, b.id));
}

/** The manifest minus the four fields a round trip may change. */
export function manifestCore(m: WorkspaceExportManifest): Omit<WorkspaceExportManifest, "workspaceId" | "workspaceName" | "versionId" | "exportedAt"> {
  const { workspaceId: _w, workspaceName: _n, versionId: _v, exportedAt: _e, ...rest } = m;
  return rest;
}

// ---------------------------------------------------------------------------
// The round-trip assertions every pair runs (portability.test.ts and the
// Docker file share them).
// ---------------------------------------------------------------------------

export interface OpenedWorkspace {
  workspaceId: string;
  backend: VersionBackend;
}

export interface StoreFactory {
  name: string;
  /** The backend records deletes (`documentDeletedReason` on the DocStore). */
  tombstones: boolean;
  /** A fresh, empty workspace in this kind of store. */
  open(): Promise<OpenedWorkspace>;
}

export interface Side {
  ws: OpenedWorkspace;
  store: DocStore;
}

export async function openSide(factory: StoreFactory): Promise<Side> {
  const ws = await factory.open();
  return { ws, store: docStoreFor(ws.backend, ws.workspaceId, factory.tombstones) };
}

const EXPORTED_AT = "2026-12-11T12:00:00.000Z";

/**
 * Export `from` (already seeded) and import the zip into `to`, asserting
 * §13's byte-identity and the brief's five checks. Returns the target's tip
 * entries so a chain can carry on.
 */
export async function hop(label: string, from: Side, to: Side): Promise<void> {
  const before = await tipEntries(from.store);
  const zip = await exportZip(from.store, { workspaceId: from.ws.workspaceId, workspaceName: `src-${label}`, exportedAt: EXPORTED_AT });
  // 4a. The manifest names the source's tip version and the same files.
  expect(zip.manifest.versionId, `${label}: manifest versionId`).toBe(before.versionId);
  expect(zip.manifest.files.map((f) => f.path), `${label}: manifest paths`).toEqual(before.entries.map((e) => e[0]));
  expect(zip.manifest.files.map((f) => f.sha256), `${label}: manifest sha256s`).toEqual(before.entries.map((e) => e[1]));

  const logBefore = await logEntries(to.ws.backend);
  const imported = await importZip(to.store, zip.bytes);
  expect(imported.corrupt, `${label}: corrupt entries`).toEqual([]);
  expect(imported.archiveSkipped, `${label}: entries the archive dropped`).toEqual([]);
  expect(imported.result.skipped, `${label}: entries the target store skipped`).toEqual([]);
  expect(imported.result.imported, `${label}: imported paths`).toEqual(before.entries.map((e) => e[0]));

  // 2. Byte-identical tips.
  const after = await tipEntries(to.store);
  const diff = firstDifference(before.entries, after.entries);
  expect(diff, `${label}: the target's tip differs from the source's — ${diff}`).toBeNull();

  // 3. Exactly one new commit, kind import.
  const logAfter = await logEntries(to.ws.backend);
  expect(logAfter.length, `${label}: commits the import added`).toBe(logBefore.length + 1);
  expect(logAfter.slice(1).map((e) => e.id), `${label}: the import sits on the previous head`).toEqual(logBefore.map((e) => e.id));
  expect(logAfter[0]!.kind, `${label}: the import commit's kind`).toBe("import");
  expect(logAfter[0]!.id, `${label}: the target tip is the import`).toBe(after.versionId);
  expect(imported.result.versionId).toBe(after.versionId);

  // 4b. Re-exporting the target carries the same file entries; the manifests
  // differ only in workspaceId / workspaceName / versionId / exportedAt.
  const again = await exportZip(to.store, { workspaceId: to.ws.workspaceId, workspaceName: `dst-${label}`, exportedAt: EXPORTED_AT });
  expect(again.manifest.versionId).toBe(after.versionId);
  expect(manifestCore(again.manifest), `${label}: re-exported manifest`).toEqual(manifestCore(zip.manifest));

  // 5. The markers read the same through the target's DocStore.
  for (const path of ["notes/plan.md", "notes/decision.md"]) {
    expect(await markersOf(to.store, path), `${label}: markers on ${path}`).toEqual(await markersOf(from.store, path));
  }
}

/** Assert the seed's own shape on a freshly seeded source (so a pair never passes on an emptier seed). */
export async function assertSeedShape(store: DocStore): Promise<void> {
  const tip = await tipEntries(store);
  expect(tip.entries.map((e) => e[0])).toEqual([...SEED_PATHS]);
  const bytesOf = (path: string): Uint8Array => tip.entries.find((e) => e[0] === path)![2];
  expect(Buffer.from(bytesOf("crlf.md")).includes("\r\n")).toBe(true);
  expect(Array.from(bytesOf("bom.md").subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  expect(bytesOf("empty.md").byteLength).toBe(0);
  expect(Buffer.from(bytesOf("img/pic.png")).equals(Buffer.from(PNG))).toBe(true);
  expect(Buffer.from(bytesOf("thrice.md")).toString("utf8")).toBe("# Thrice\n\nThird.\n");
  const plan = await markersOf(store, "notes/plan.md");
  expect(plan.map((m) => m.type).sort()).toEqual(["comment", "suggestion"]);
  const comment = plan.find((m) => m.type === "comment")!;
  expect(comment.anchor).toBe("Ship the export first.");
  expect(comment.replies.map((r) => r.text)).toEqual(["Yes — export, then import."]);
  const decision = await markersOf(store, "notes/decision.md");
  expect(decision.map((m) => m.type)).toEqual(["approval"]);
}

/** Seed a fresh `source` workspace and round-trip it into a fresh `target` one. */
export async function assertRoundTrip(source: StoreFactory, target: StoreFactory): Promise<void> {
  const from = await openSide(source);
  await seedWorkspace(from.store);
  await assertSeedShape(from.store);
  const to = await openSide(target);
  await hop(`${source.name} → ${target.name}`, from, to);
}

/** Seed the first store, hop through each next one, and compare the end with the start. */
export async function chainRoundTrip(chain: readonly StoreFactory[]): Promise<void> {
  const first = await openSide(chain[0]!);
  await seedWorkspace(first.store);
  await assertSeedShape(first.store);
  const start = await tipEntries(first.store);
  let prev = first;
  for (let i = 1; i < chain.length; i++) {
    const next = await openSide(chain[i]!);
    await hop(`${chain[i - 1]!.name} → ${chain[i]!.name} (chain hop ${i})`, prev, next);
    prev = next;
  }
  const end = await tipEntries(prev.store);
  const diff = firstDifference(start.entries, end.entries);
  expect(diff, `chain end differs from its start — ${diff}`).toBeNull();
  for (const path of ["notes/plan.md", "notes/decision.md"]) {
    expect(await markersOf(prev.store, path)).toEqual(await markersOf(first.store, path));
  }
}

// ---------------------------------------------------------------------------
// The four Docker-free store factories (§15 item 10: portability factories).
// ---------------------------------------------------------------------------

export const storeCtx = (workspaceId: string): StoreOpenContext => ({
  workspaceId,
  workspaceName: workspaceId,
  env: {},
  log: () => {},
});

export interface FactorySet {
  memory: StoreFactory;
  fs: StoreFactory;
  s3: StoreFactory;
  github: StoreFactory;
  all: StoreFactory[];
  /** Track a store opened elsewhere (the Postgres factory) so cleanup closes it. */
  track(store: OpenedStore): void;
  /** Close every opened store and remove every tmp folder. Run after each test. */
  cleanup(): Promise<void>;
}

export function createDockerFreeFactories(): FactorySet {
  const opened: OpenedStore[] = [];
  const dirs: string[] = [];
  const memoryStore = createMemoryVersionStore();
  const s3Client = createFakeS3ObjectClient();
  const githubApi = createFakeGitHubApi();
  let repos = 0;

  const memory: StoreFactory = {
    name: "memory",
    tombstones: true,
    async open() {
      const workspaceId = ulid();
      return { workspaceId, backend: memoryStore.backendFor(ulid(), workspaceId) };
    },
  };
  const fs: StoreFactory = {
    name: "fs",
    tombstones: true,
    async open() {
      const workspaceId = ulid();
      const root = await mkdtemp(join(tmpdir(), "dm-portability-fs-"));
      dirs.push(root);
      const store = await openFsStore({ root, durable: true, watch: false, ctx: storeCtx(workspaceId) });
      opened.push(store);
      return { workspaceId, backend: store.backend };
    },
  };
  const s3: StoreFactory = {
    name: "s3 (fake client)",
    tombstones: true,
    async open() {
      const workspaceId = ulid();
      const store = await openS3StoreWithClient({
        location: { bucket: "portability", prefix: `ws/${ulid().toLowerCase()}`, mirror: false, endpoint: null, region: null, forcePathStyle: null },
        ctx: storeCtx(workspaceId),
        client: s3Client,
      });
      opened.push(store);
      return { workspaceId, backend: store.backend };
    },
  };
  const github: StoreFactory = {
    name: "github (fake API)",
    tombstones: false,
    async open() {
      const workspaceId = ulid();
      const repo = `portability-${++repos}`;
      // A fresh repo holds one outside commit (README.md at the root); the workspace is `ws/`.
      githubApi.createRepo("acme", repo);
      const store = await openGitHubStoreWithApi({
        location: { owner: "acme", repo, ref: null, dir: "ws", apiUrl: "https://api.github.com", tokenEnv: null },
        ctx: storeCtx(workspaceId),
        api: githubApi,
      });
      opened.push(store);
      return { workspaceId, backend: store.backend };
    },
  };
  return {
    memory,
    fs,
    s3,
    github,
    all: [memory, fs, s3, github],
    track: (store) => opened.push(store),
    async cleanup() {
      for (const s of opened.splice(0)) await s.close();
      for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
    },
  };
}
