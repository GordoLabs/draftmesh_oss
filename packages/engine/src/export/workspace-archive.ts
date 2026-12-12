// Workspace export / import archive (hosted-only Phase 2 wave A; #1407,
// specs/workspace-export-import-design.md, ADR-040 decision 2).
//
// "Export is how you be local": a workspace leaves DraftMesh as a zip of the
// real files at their workspace-relative paths, every DraftMesh marker still
// in the bytes (D1 — unlike the skill export, which strips them because a
// skill folder is for another program), plus ONE manifest under the dot-
// prefixed location the store never syncs (D2). Import reads the same zip, or
// a hand-made folder zip with no manifest at all (D8).
//
// Deliberately handed a listing and a reader rather than a store: the hosted
// `BackendDocStore` lists the tree at a version, reads one file at a time
// (issue #1501: an export never holds the tree) and writes the imported files
// as one version; this module only decides what goes in the zip and what
// comes out of it. Everything a path can do wrong — escape, hide under a dot
// prefix, name a format the store does not hold — is DROPPED AND REPORTED
// here, never repaired and never fatal (D8): a partial import that looks
// complete is the failure mode.

import { isKnownDocPath, isSafeRelativePath, isSyncableAssetPath, isRefusedSyncLocation } from "@draftmesh/contracts";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";
import { inflateSync } from "fflate";

/** The manifest's `format` discriminator; anything else is not our zip. */
export const WORKSPACE_EXPORT_FORMAT = "draftmesh-workspace-export";
/** The manifest's current schema version. */
export const WORKSPACE_EXPORT_MANIFEST_VERSION = 1;
/** Where the manifest sits inside the zip — a refused sync location on purpose. */
export const WORKSPACE_EXPORT_MANIFEST_PATH = ".draftmesh/export.json";

/**
 * D3: what a hosted workspace tree can hold, and so what an export carries
 * and an import admits — every registered document format (text and binary)
 * and every image asset. One predicate, so export and import cannot disagree.
 */
export function isWorkspaceExportPath(path: string): boolean {
  return isKnownDocPath(path) || isSyncableAssetPath(path);
}

export interface WorkspaceExportManifestFile {
  path: string;
  bytes: number;
  sha256: string;
  /**
   * Present only on a file a workspace import would refuse (issue #1517):
   * the import's own skip reason. The file is in the zip all the same — an
   * export never drops bytes — but importing the zip will skip it. Advisory:
   * an import judges every file itself and never reads this.
   */
  notImportable?: string;
}

export interface WorkspaceExportManifest {
  format: typeof WORKSPACE_EXPORT_FORMAT;
  version: typeof WORKSPACE_EXPORT_MANIFEST_VERSION;
  workspaceId: string;
  workspaceName: string;
  /** The exported version; "" for an empty workspace with no version yet. */
  versionId: string;
  exportedAt: string;
  /** Sorted by path. */
  files: WorkspaceExportManifestFile[];
}

/** One file of the tree to export: its path and, where the store records it, its size. */
export interface WorkspaceExportListing {
  path: string;
  /** The stored byte length; null when the store cannot say without reading the file. */
  bytes: number | null;
}

export type WorkspaceArchiveSkipReason = "unsafe_path" | "out_of_scope" | "too_large" | "not_a_file" | "corrupt";

export interface WorkspaceArchiveSkipped {
  path: string;
  reason: WorkspaceArchiveSkipReason;
}

interface WorkspaceArchiveIdentity {
  workspaceId: string;
  workspaceName: string;
  versionId: string;
  /** ISO-8601; also the mtime every zip entry carries, so the bytes are reproducible. */
  exportedAt: string;
}

export interface PlanWorkspaceArchiveInput extends WorkspaceArchiveIdentity {
  files: readonly WorkspaceExportListing[];
}

export interface WorkspaceArchivePlan {
  /** The files the archive will carry, sorted by path. */
  files: WorkspaceExportListing[];
  skipped: WorkspaceArchiveSkipped[];
  /**
   * An UPPER BOUND on the finished zip, in bytes: every file's stored size
   * (an entry is stored verbatim when deflate would not shrink it, so its
   * body never exceeds this), the zip's own headers, and the manifest at its
   * largest. Null when any file's size is unknown.
   */
  maxArchiveBytes: number | null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/**
 * Entry names only (issue #1530): a name is the file's path, and a leading
 * BOM (U+FEFF) is part of it. The default decoder drops one, which imported
 * an exported `\uFEFFa.md` as `a.md`.
 */
const nameDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

function byPath<T extends { path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

// The zip container, as `writeWorkspaceArchive` writes it and
// `openWorkspaceArchive` reads it.
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
/**
 * One manifest `files` row, pretty-printed, less its JSON-encoded path: 145
 * bytes at a 16-digit size, plus up to 43 for a `notImportable` reason.
 */
const MANIFEST_ROW_BYTES = 208;

function manifestBytes(manifest: WorkspaceExportManifest): Uint8Array {
  return encoder.encode(JSON.stringify(manifest, null, 2) + "\n");
}

/**
 * Decide the export tree from PATHS ALONE (issue #1501): nothing here reads a
 * file, so a route can count, bound and refuse an export before it has cost a
 * single blob read. A path outside D3's scope, a path that is not a safe
 * relative path, or one under a refused (dot-prefixed) location is skipped
 * and reported. Duplicate paths keep the first occurrence.
 */
export function planWorkspaceArchive(input: PlanWorkspaceArchiveInput): WorkspaceArchivePlan {
  const files: WorkspaceExportListing[] = [];
  const skipped: WorkspaceArchiveSkipped[] = [];
  const seen = new Set<string>();
  for (const file of input.files) {
    const path = file.path;
    if (!isSafeRelativePath(path) || path.includes("\\") || isRefusedSyncLocation(path)) {
      skipped.push({ path, reason: "unsafe_path" });
      continue;
    }
    if (!isWorkspaceExportPath(path)) {
      skipped.push({ path, reason: "out_of_scope" });
      continue;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    files.push({ path, bytes: file.bytes });
  }
  files.sort(byPath);

  const entryOverhead = (path: string): number =>
    LOCAL_HEADER_BYTES + CENTRAL_HEADER_BYTES + 2 * Buffer.byteLength(path, "utf8");
  let bound: number | null =
    END_RECORD_BYTES +
    entryOverhead(WORKSPACE_EXPORT_MANIFEST_PATH) +
    manifestBytes(emptyManifest(input)).byteLength;
  for (const file of files) {
    if (file.bytes === null) {
      bound = null;
      break;
    }
    bound += file.bytes + entryOverhead(file.path) + MANIFEST_ROW_BYTES + Buffer.byteLength(JSON.stringify(file.path), "utf8");
  }
  return { files, skipped, maxArchiveBytes: bound };
}

function emptyManifest(identity: WorkspaceArchiveIdentity): WorkspaceExportManifest {
  return {
    format: WORKSPACE_EXPORT_FORMAT,
    version: WORKSPACE_EXPORT_MANIFEST_VERSION,
    workspaceId: identity.workspaceId,
    workspaceName: identity.workspaceName,
    versionId: identity.versionId,
    exportedAt: identity.exportedAt,
    files: [],
  };
}

/** The files read past `maxContentBytes`: the listing's sizes were unknown, or wrong. */
export class WorkspaceArchiveTooLargeError extends Error {
  readonly code = "workspace_archive_too_large";
  constructor(path: string) {
    super(`workspace archive: the files pass the export ceiling at "${path}"`);
    this.name = "WorkspaceArchiveTooLargeError";
  }
}

export interface WriteWorkspaceArchiveInput extends WorkspaceArchiveIdentity {
  /** `planWorkspaceArchive(...).files`: admitted, deduplicated, sorted by path. */
  files: readonly WorkspaceExportListing[];
  /** ONE file's content: text as the store holds it (written as UTF-8), else bytes verbatim. */
  read: (path: string) => Promise<string | Uint8Array>;
  /**
   * Where the zip goes, in order. Awaited, so a slow consumer holds the
   * writer back (and with it the reads) instead of the bytes piling up.
   */
  write: (chunk: Uint8Array) => void | Promise<void>;
  /** Aborting rejects the write with `signal.reason` and starts no further read. */
  signal?: AbortSignal;
  /** Ceiling on the sum of the files' bytes AS READ; past it the write throws `WorkspaceArchiveTooLargeError`. */
  maxContentBytes: number;
  /** How many files may be read ahead of the one being written (default 4, at least 1). */
  readAheadFiles?: number;
  /** Ceiling on the LISTED bytes of the files read ahead (default 8 MiB); one file is always allowed. */
  readAheadBytes?: number;
  /**
   * Why a workspace import would refuse this file, or null when it would
   * take it (issue #1517). The answer is recorded on the file's manifest
   * row; the file is written either way. Kept short: a reason, not prose.
   */
  judge?: (path: string, data: Uint8Array) => string | null;
}

export interface WrittenWorkspaceArchive {
  manifest: WorkspaceExportManifest;
  /** The zip's length. */
  bytes: number;
}

const deflateRawAsync = promisify(deflateRaw);

/** Settle with `promise`, or reject with the abort reason the moment `signal` aborts. */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * One mtime for every entry: two exports of the same tree at the same instant
 * are byte-identical zips, and a diff between two exports shows only the
 * files that changed. In UTC, so the bytes do not depend on the host's zone;
 * an unparsable date, or one outside the DOS range, is 1980-01-01 rather
 * than "now" for the same reason.
 */
function dosDateTime(exportedAt: string): { time: number; date: number } {
  const parsed = new Date(exportedAt);
  const year = parsed.getUTCFullYear();
  if (Number.isNaN(year) || year < 1980 || year > 2107) return { time: 0, date: (1 << 5) | 1 };
  return {
    time: (parsed.getUTCHours() << 11) | (parsed.getUTCMinutes() << 5) | (parsed.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((parsed.getUTCMonth() + 1) << 5) | parsed.getUTCDate(),
  };
}

/**
 * Write the export zip ONE FILE AT A TIME (issue #1501): read a file, hash
 * it, deflate it off the event loop (zlib's thread pool), hand its entry to
 * `write`, drop it, read the next. What is held at once is the file being
 * written, the few read ahead of it (`readAheadFiles` / `readAheadBytes`),
 * and the central directory (46 bytes + the path, per file) — never the tree
 * and never the finished zip. The manifest goes last, so it can carry each
 * file's size and sha256 as they were written.
 *
 * The container is plain zip (no zip64, no data descriptors): each entry's
 * sizes and CRC-32 are in its local header, deflate at level 6, or stored
 * verbatim when deflate would not shrink it. The caller bounds the tree
 * (`WORKSPACE_ARCHIVE_MAX_ENTRIES`, a ceiling far below 4 GiB) before calling.
 *
 * Throws what `read` or `write` throw, the abort reason when `signal` aborts,
 * and `WorkspaceArchiveTooLargeError` when the bytes read pass
 * `maxContentBytes`. A throw leaves a truncated zip behind in the sink: the
 * caller must discard it, never present it as an archive.
 */
export async function writeWorkspaceArchive(input: WriteWorkspaceArchiveInput): Promise<WrittenWorkspaceArchive> {
  const { signal } = input;
  const readAheadFiles = Math.max(1, input.readAheadFiles ?? 4);
  const readAheadBytes = input.readAheadBytes ?? 8 * 1024 * 1024;
  const { time, date } = dosDateTime(input.exportedAt);
  const central: Buffer[] = [];
  let offset = 0;

  const emit = async (chunk: Uint8Array): Promise<void> => {
    offset += chunk.byteLength;
    await untilAbort(Promise.resolve(input.write(chunk)), signal);
  };

  const addEntry = async (path: string, data: Uint8Array): Promise<void> => {
    const name = Buffer.from(path, "utf8");
    const deflated = await untilAbort(deflateRawAsync(data, { level: 6 }), signal);
    const stored = deflated.byteLength >= data.byteLength;
    const body = stored ? data : deflated;
    // Bit 11: the name is UTF-8. Set only when it has to be, as fflate does.
    const flags = name.byteLength === path.length ? 0 : 0x800;
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0); // version needed: 2.0 (deflate)
    fields.writeUInt16LE(flags, 2);
    fields.writeUInt16LE(stored ? 0 : 8, 4);
    fields.writeUInt16LE(time, 6);
    fields.writeUInt16LE(date, 8);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(body.byteLength, 14);
    fields.writeUInt32LE(data.byteLength, 18);
    fields.writeUInt16LE(name.byteLength, 22);
    fields.writeUInt16LE(0, 24); // no extra field
    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    const head = Buffer.alloc(6);
    head.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    head.writeUInt16LE(20, 4); // version made by
    const tail = Buffer.alloc(14); // comment length, disk, internal and external attributes: all zero
    tail.writeUInt32LE(offset, 10); // where this entry's local header starts
    central.push(Buffer.concat([head, fields, tail, name]));
    await emit(Buffer.concat([local, fields, name]));
    await emit(body);
  };

  // The read-ahead window: reads are started in path order and consumed in
  // path order, so the output is the same whatever the window is.
  const pending: { file: WorkspaceExportListing; content: Promise<string | Uint8Array> }[] = [];
  let pendingBytes = 0;
  let next = 0;
  const fill = (): void => {
    while (next < input.files.length) {
      const file = input.files[next]!;
      if (
        pending.length > 0 &&
        (file.bytes === null || pending.length >= readAheadFiles || pendingBytes + file.bytes > readAheadBytes)
      ) {
        break;
      }
      next += 1;
      const content = input.read(file.path);
      // Consumed below in order; a read that fails behind an earlier failure
      // (or an abort) must not surface as an unhandled rejection.
      content.catch(() => {});
      pending.push({ file, content });
      pendingBytes += file.bytes ?? 0;
    }
  };

  const manifest = emptyManifest(input);
  let contentBytes = 0;
  for (;;) {
    signal?.throwIfAborted();
    fill();
    const head = pending.shift();
    if (head === undefined) break;
    const content = await untilAbort(head.content, signal);
    pendingBytes -= head.file.bytes ?? 0;
    const data = typeof content === "string" ? encoder.encode(content) : content;
    contentBytes += data.byteLength;
    if (contentBytes > input.maxContentBytes) throw new WorkspaceArchiveTooLargeError(head.file.path);
    const notImportable = input.judge?.(head.file.path, data) ?? null;
    manifest.files.push({
      path: head.file.path,
      bytes: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex"),
      ...(notImportable === null ? {} : { notImportable }),
    });
    await addEntry(head.file.path, data);
  }
  await addEntry(WORKSPACE_EXPORT_MANIFEST_PATH, manifestBytes(manifest));

  const directoryOffset = offset;
  for (const entry of central) await emit(entry);
  const end = Buffer.alloc(END_RECORD_BYTES);
  end.writeUInt32LE(EOCD_SIGNATURE, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - directoryOffset, 12);
  end.writeUInt32LE(directoryOffset, 16);
  await emit(end);
  return { manifest, bytes: offset };
}

export interface ParseWorkspaceArchiveOptions {
  /** Per-entry ceiling on the INFLATED bytes, by path (the store's per-class cap). */
  maxEntryBytes: (path: string) => number;
  /** Ceiling on the sum of inflated bytes. */
  maxTotalBytes: number;
}

export type ParseWorkspaceArchiveError = "not_a_zip" | "bad_manifest" | "too_large" | "empty";

/** The archive's own ceiling on entries: a real central-directory entry is ≥ 46 bytes. */
export const WORKSPACE_ARCHIVE_MAX_ENTRIES = 50_000;

interface CentralEntry {
  name: string;
  /** The name exactly as the directory spells it; a local header must spell it the same. */
  nameBytes: Uint8Array;
  /** General-purpose flags (bit 3: sizes and CRC follow the data, bit 11: UTF-8 name). */
  flags: number;
  /** 0 = stored, 8 = deflate; anything else is refused per entry. */
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc: number;
  /** Where the entry's local header starts. */
  localOffset: number;
}

type DirectoryError = { ok: false; error: ParseWorkspaceArchiveError; detail: string };

const notZip = (detail: string): DirectoryError => ({ ok: false, error: "not_a_zip", detail });
const tooLarge = (detail: string): DirectoryError => ({ ok: false, error: "too_large", detail });

function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

/**
 * A window of the archive at its absolute offset: the tail and the directory
 * region read from disk, addressed by their offsets in the whole file.
 */
class ArchiveWindow {
  private readonly view: DataView;
  constructor(
    readonly bytes: Uint8Array,
    /** The absolute offset of `bytes[0]`. */
    readonly base: number
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  has(position: number, length: number): boolean {
    return position >= this.base && position + length <= this.base + this.bytes.byteLength;
  }
  u16(position: number): number {
    return this.view.getUint16(position - this.base, true);
  }
  u32(position: number): number {
    return this.view.getUint32(position - this.base, true);
  }
  slice(position: number, length: number): Uint8Array {
    return this.bytes.subarray(position - this.base, position - this.base + length);
  }
}

/** The end-of-central-directory search window: the record plus the largest comment. */
const END_SEARCH_BYTES = END_RECORD_BYTES + 0xffff;

/**
 * Find the end record in `tail` (which must end at the archive's end and
 * reach back to `max(0, size - END_SEARCH_BYTES)` for a full search), the
 * LAST signature first, as fflate searches.
 */
function findEndRecord(tail: ArchiveWindow, size: number): number {
  for (let o = size - END_RECORD_BYTES; o >= Math.max(0, size - END_SEARCH_BYTES, tail.base); o--) {
    if (tail.u32(o) === EOCD_SIGNATURE) return o;
  }
  return -1;
}

interface EndRecord {
  eocd: number;
  count: number;
  cdSize: number;
  cdOffset: number;
}

/**
 * The end record's claims, bounded: no zip64 (the import ceiling is far
 * below 4 GiB, and a zip64 record can claim 2^32 entries from a 98-byte
 * body), the entry-count ceiling, and a directory that ends before its end
 * record. `locator` is the u32 twenty bytes before the record, null when the
 * record starts within the archive's first twenty bytes.
 */
function checkEndRecord(tail: ArchiveWindow, eocd: number, locator: number | null): { ok: true; end: EndRecord } | DirectoryError {
  const count = tail.u16(eocd + 10);
  const cdSize = tail.u32(eocd + 12);
  const cdOffset = tail.u32(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return tooLarge("zip64 archives are not accepted; a workspace import is far smaller than 4 GiB");
  }
  // fflate honours a zip64 end-of-central-directory LOCATOR just before the
  // end record and then walks the zip64 record's 32-bit entry count — so the
  // locator is refused whatever the end record says.
  if (locator === 0x07064b50) {
    return tooLarge("zip64 archives are not accepted; a workspace import is far smaller than 4 GiB");
  }
  // fflate reads the entries-on-this-disk count; we read the total. They
  // must agree, or the two parsers would walk different directories.
  if (tail.u16(eocd + 8) !== count) return notZip("the end record's two entry counts disagree");
  if (count > WORKSPACE_ARCHIVE_MAX_ENTRIES) {
    return tooLarge(`${count} entries; the ceiling is ${WORKSPACE_ARCHIVE_MAX_ENTRIES}`);
  }
  if (cdOffset + cdSize > eocd) return notZip("the central directory runs past its end record");
  return { ok: true, end: { eocd, count, cdSize, cdOffset } };
}

/** The most one central-directory entry can span: its header and three 16-bit-length fields. */
const CENTRAL_ENTRY_MAX_BYTES = CENTRAL_HEADER_BYTES + 3 * 0xffff;

/**
 * The most of a central directory either reader will walk. A real one is
 * 46 bytes plus a name (and a small extra) per entry — about 17 MB at the
 * entry ceiling with 255-byte names — so a directory past this is refused
 * `too_large` instead of read into memory whole.
 */
export const WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;

/**
 * The bytes the directory walk can reach: from the directory's start toward
 * the end record, but never past what `count` entries can span — so a claim
 * of one entry at offset 0 of a 1 GiB file costs one entry's worth of bytes,
 * not the file. (The walk below bounds each entry by the END RECORD, not by
 * `cdSize`, exactly as fflate walks it; this is the same bound on its reach.)
 */
function directoryReach(end: EndRecord): number {
  return Math.min(end.eocd - end.cdOffset, end.count * CENTRAL_ENTRY_MAX_BYTES, WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES);
}

/**
 * Walk the central directory ourselves, before anything is inflated. The
 * directory is the archive's CLAIM about its entries: per-entry sizes are
 * read once so stored entries are charged the bytes that will actually be
 * copied (`compressedSize`), not the declared original. A name decodes as
 * UTF-8 when general-purpose bit 11 is set, else as Latin-1, and keeps a
 * leading BOM (issue #1530). A name listed twice is
 * REFUSED, not "last one wins" (see below), so an admitted listing never
 * holds a duplicate.
 */
function walkCentralDirectory(region: ArchiveWindow, end: EndRecord): { ok: true; entries: Map<string, CentralEntry> } | DirectoryError {
  const { eocd, count } = end;
  // Past this the walk would leave the bytes `directoryReach` read.
  const limit = end.cdOffset + directoryReach(end);
  const tooBig = (): DirectoryError =>
    tooLarge(`the central directory is implausibly large; the ceiling is ${WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES} bytes`);
  const entries = new Map<string, CentralEntry>();
  let o = end.cdOffset;
  for (let i = 0; i < count; i++) {
    if (o + 46 > eocd) return notZip("a central-directory entry is malformed");
    if (o + 46 > limit) return tooBig();
    if (region.u32(o) !== CENTRAL_SIGNATURE) return notZip("a central-directory entry is malformed");
    const flags = region.u16(o + 8);
    const method = region.u16(o + 10);
    const crc = region.u32(o + 16);
    const compressedSize = region.u32(o + 20);
    const uncompressedSize = region.u32(o + 24);
    const nameLength = region.u16(o + 28);
    const extraLength = region.u16(o + 30);
    const commentLength = region.u16(o + 32);
    const localOffset = region.u32(o + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      return tooLarge("zip64 entries are not accepted");
    }
    if (o + 46 + nameLength > eocd) return notZip("a central-directory entry is malformed");
    if (o + 46 + nameLength > limit) return tooBig();
    // A copy, so the directory region is released once the walk is done.
    const nameBytes = region.slice(o + 46, nameLength).slice();
    const name = (flags & 0x800) !== 0 ? nameDecoder.decode(nameBytes) : latin1(nameBytes);
    // A name listed twice is refused outright: the listing holds one entry
    // per path, so a second would be vetted and charged but silently shadowed.
    if (entries.has(name)) return notZip(`the archive lists "${name}" twice`);
    entries.set(name, { name, nameBytes, flags, method, compressedSize, uncompressedSize, crc, localOffset });
    o += 46 + nameLength + extraLength + commentLength;
  }
  return { ok: true, entries };
}

interface VettedEntries {
  /** Admitted entries by path, the manifest among them when the zip carries one. */
  admitted: Map<string, CentralEntry>;
  skipped: WorkspaceArchiveSkipped[];
}

/**
 * Every bound on the directory's claims, applied BEFORE anything is
 * inflated: per-entry path rules, the per-entry charge by path, the running
 * total and the manifest's size.
 */
function vetEntries(entries: Map<string, CentralEntry>, opts: ParseWorkspaceArchiveOptions): { ok: true; value: VettedEntries } | DirectoryError {
  const skipped: WorkspaceArchiveSkipped[] = [];
  const admitted = new Map<string, CentralEntry>();
  let total = 0;
  for (const [name, entry] of entries) {
    if (name.endsWith("/")) continue; // a directory entry; every folder zip has them
    if (name === WORKSPACE_EXPORT_MANIFEST_PATH) {
      // The manifest is small by construction; a huge one is not ours.
      if (Math.max(entry.compressedSize, entry.uncompressedSize) > MANIFEST_MAX_BYTES) {
        return { ok: false, error: "too_large", detail: "the manifest is implausibly large" };
      }
      admitted.set(name, entry);
      continue;
    }
    const path = name;
    // A backslash is a separator on a member's computer and a file name here;
    // a path with one never unpacks as written (the store refuses it on
    // create for the same reason).
    if (!isSafeRelativePath(path) || path.includes("\\") || isRefusedSyncLocation(path)) {
      skipped.push({ path, reason: "unsafe_path" });
      continue;
    }
    if (!isWorkspaceExportPath(path)) {
      skipped.push({ path, reason: "out_of_scope" });
      continue;
    }
    if (entry.method !== 0 && entry.method !== 8) {
      skipped.push({ path, reason: "corrupt" });
      continue;
    }
    const charge = entryCharge(entry);
    if (charge > opts.maxEntryBytes(path)) {
      skipped.push({ path, reason: "too_large" });
      continue;
    }
    total += charge;
    if (total > opts.maxTotalBytes) {
      return { ok: false, error: "too_large", detail: `the archive inflates past the import ceiling at "${path}"` };
    }
    admitted.set(path, entry);
  }
  return { ok: true, value: { admitted, skipped } };
}

/** The manifest's own ceiling, compressed or not. */
const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

/**
 * What reading this entry allocates or copies: a stored entry is a copy of
 * its compressed bytes, whatever the directory says its original size was;
 * a deflate entry inflates into a buffer of its declared size.
 */
function entryCharge(entry: CentralEntry): number {
  return entry.method === 0 ? Math.max(entry.compressedSize, entry.uncompressedSize) : entry.uncompressedSize;
}

function emptyArchive(): DirectoryError {
  return { ok: false, error: "empty", detail: "the archive holds no document or image DraftMesh can import" };
}

function badManifest(): DirectoryError {
  return {
    ok: false,
    error: "bad_manifest",
    detail: `${WORKSPACE_EXPORT_MANIFEST_PATH} is not a ${WORKSPACE_EXPORT_FORMAT} v${WORKSPACE_EXPORT_MANIFEST_VERSION} manifest`,
  };
}

/** Random access to an archive that is not in memory: a spooled upload on disk, typically. */
export interface ArchiveByteSource {
  /** The archive's length in bytes. */
  size: number;
  /**
   * Up to `length` bytes from `position`. Fewer bytes than asked mean the
   * archive ends there (or shrank): the reader treats it as truncated.
   */
  read(position: number, length: number): Promise<Uint8Array>;
}

export interface OpenedWorkspaceArchive {
  /** The manifest when the zip carried one; null for a plain folder zip. */
  manifest: WorkspaceExportManifest | null;
  /**
   * Admitted entries, sorted by path, with the size the directory declares
   * (what `read` returns when it returns anything). A name the directory
   * lists twice refuses the whole archive, so a path appears once.
   */
  files: { path: string; bytes: number }[];
  /** Entries dropped by the directory's claims alone, sorted by path. */
  skipped: WorkspaceArchiveSkipped[];
  /**
   * Inflate ONE listed entry. Null when its bytes cannot be trusted — the
   * local header disagrees with the directory, its range leaves the data
   * region, it does not inflate, or the result does not match the
   * directory's length and CRC-32 — and the caller reports it `corrupt`.
   * Throws for a path the listing does not hold, and what `source.read` throws.
   */
  read(path: string): Promise<Uint8Array | null>;
}

export type OpenWorkspaceArchiveResult = { ok: true; value: OpenedWorkspaceArchive } | DirectoryError;

/**
 * Read up to `length` bytes at `position` in pieces of at most `piece`,
 * into ONE buffer of `length`. Null when the source ends first.
 */
async function readExactly(source: ArchiveByteSource, position: number, length: number, piece: number): Promise<Uint8Array | null> {
  if (length === 0) return new Uint8Array(0);
  if (position < 0 || position + length > source.size) return null;
  let out: Uint8Array | null = null;
  let filled = 0;
  while (filled < length) {
    const want = Math.min(length - filled, piece);
    const chunk = await source.read(position + filled, want);
    if (chunk.byteLength < want) return null;
    if (want === length) return chunk.byteLength === want ? chunk : chunk.subarray(0, want);
    out ??= new Uint8Array(length);
    out.set(chunk.subarray(0, want), filled);
    filled += want;
  }
  return out;
}

/**
 * The most compressed bytes a deflate entry of `uncompressed` bytes may
 * claim before its read is refused: the 9-bit fixed-Huffman worst case of an
 * eighth over, plus room for block headers. Every real deflater (zlib,
 * fflate, 7-Zip) stays far under it — they fall back to stored blocks, five
 * bytes per block — and without it a deflate entry charged ten bytes could
 * make `read` pull gigabytes of "compressed" input.
 */
export function maxDeflatedBytes(uncompressed: number): number {
  return uncompressed + Math.ceil(uncompressed / 8) + 1024;
}

type EntryRead = { ok: true; data: Uint8Array } | { ok: false; why: "mismatch" | "inflate"; detail: string };

/**
 * Open an archive for import WITHOUT holding it (#1506, design D13): the end
 * record and the central directory are read through `source`, walked and
 * vetted (`walkCentralDirectory`, `vetEntries`), then the listing is returned with nothing
 * inflated but the manifest. Each file is inflated only when `read` asks for
 * it, so what this module holds at once is the directory plus one entry.
 *
 * Reads are bounded: the end-record search reads the last 42 bytes (or, for
 * a zip with a trailing comment, the 64 KiB a comment can span); the
 * directory read stops where `count` entries must end; an entry's read is
 * its local header, its name, and its compressed bytes in pieces no larger
 * than its charge or the directory.
 *
 * Each of these drops one entry (`read` returns null), never the archive: the entry's local
 * header must carry the directory's signature, name bytes and method, and
 * its sizes and CRC-32 unless bit 3 says they follow the data (as macOS and
 * Windows zips do); its data must end before the central directory; a deflate
 * entry's compressed size must stay within `maxDeflatedBytes`; and an entry
 * that does not inflate is one corrupt entry. For the manifest a failed check
 * is `bad_manifest` and a failed inflate is `not_a_zip`; a manifest in a
 * method other than stored or deflate is `not_a_zip` before any read.
 * (The buffered `parseWorkspaceArchive` that once ran beside this reader was
 * deleted in issue #1530: it keyed entries by fflate's BOM-stripping names.)
 */
export async function openWorkspaceArchive(source: ArchiveByteSource, opts: ParseWorkspaceArchiveOptions): Promise<OpenWorkspaceArchiveResult> {
  const size = source.size;
  if (size < END_RECORD_BYTES) return notZip("too short to be a zip archive");
  const truncated = (): DirectoryError => notZip("the archive ends before its own end");

  // The common zip has no comment: its end record is the last 22 bytes, and
  // the 20 before them are the end of the directory (the zip64 locator check).
  const shortStart = Math.max(0, size - END_RECORD_BYTES - 20);
  const shortBytes = await readExactly(source, shortStart, size - shortStart, size);
  if (shortBytes === null) return truncated();
  let tail = new ArchiveWindow(shortBytes, shortStart);
  let eocd = tail.u32(size - END_RECORD_BYTES) === EOCD_SIGNATURE ? size - END_RECORD_BYTES : -1;
  if (eocd < 0) {
    const longStart = Math.max(0, size - END_SEARCH_BYTES - 20);
    const longBytes = await readExactly(source, longStart, size - longStart, size);
    if (longBytes === null) return truncated();
    tail = new ArchiveWindow(longBytes, longStart);
    eocd = findEndRecord(tail, size);
  }
  if (eocd < 0) return notZip("no end-of-central-directory record");
  let locator: number | null = null;
  if (eocd >= 20) {
    if (tail.has(eocd - 20, 4)) locator = tail.u32(eocd - 20);
    else {
      const bytes = await readExactly(source, eocd - 20, 4, 4);
      if (bytes === null) return truncated();
      locator = new ArchiveWindow(bytes, eocd - 20).u32(eocd - 20);
    }
  }
  const checked = checkEndRecord(tail, eocd, locator);
  if (!checked.ok) return checked;
  const end = checked.end;
  const reach = directoryReach(end);
  const regionBytes = await readExactly(source, end.cdOffset, reach, Math.max(reach, 1));
  if (regionBytes === null) return truncated();
  const directory = walkCentralDirectory(new ArchiveWindow(regionBytes, end.cdOffset), end);
  if (!directory.ok) return directory;
  const vetted = vetEntries(directory.entries, opts);
  if (!vetted.ok) return vetted;
  const { admitted, skipped } = vetted.value;

  const readEntry = async (entry: CentralEntry): Promise<EntryRead> => {
    const mismatch = (detail: string): EntryRead => ({ ok: false, why: "mismatch", detail });
    // Stored or deflate, and nothing else is ever inflated. Vetting already
    // skips a file in another method; the manifest is admitted before that
    // check, so this is where it is refused — before any read, as
    // `not_a_zip` in fflate's own words.
    if (entry.method !== 0 && entry.method !== 8) {
      return { ok: false, why: "inflate", detail: `unknown compression type ${entry.method}` };
    }
    const charge = entryCharge(entry);
    // Never a read larger than the entry's own charge or the directory
    // already held — whichever is larger — so one entry's read costs no more
    // than the bound vetting already charged for it.
    const piece = Math.max(charge, reach, 1);
    const at = entry.localOffset;
    // The data region ends where the directory begins; an entry that claims
    // bytes past it is lying about something.
    const dataEnd = end.cdOffset;
    if (at + LOCAL_HEADER_BYTES > dataEnd) return mismatch("its local header lies outside the data region");
    const header = await readExactly(source, at, LOCAL_HEADER_BYTES, LOCAL_HEADER_BYTES);
    if (header === null) return mismatch("the archive ends inside its local header");
    const local = new ArchiveWindow(header, at);
    if (local.u32(at) !== LOCAL_SIGNATURE) return mismatch("no local header where the directory points");
    const flags = local.u16(at + 6);
    if (local.u16(at + 8) !== entry.method) return mismatch("its local header names another method");
    // Bit 3: the sizes and CRC follow the data (a streaming writer: macOS
    // Archive Utility, Windows) and the header's fields are zero. The
    // directory is then the only claim, checked against the inflated bytes.
    if ((flags & 0x8) === 0) {
      if (local.u32(at + 14) !== entry.crc || local.u32(at + 18) !== entry.compressedSize || local.u32(at + 22) !== entry.uncompressedSize) {
        return mismatch("its local header disagrees with the directory's sizes");
      }
    }
    const nameLength = local.u16(at + 26);
    const extraLength = local.u16(at + 28);
    if (nameLength !== entry.nameBytes.byteLength) return mismatch("its local header names another file");
    const dataStart = at + LOCAL_HEADER_BYTES + nameLength + extraLength;
    if (dataStart + entry.compressedSize > dataEnd) return mismatch("its data runs into the central directory");
    const name = await readExactly(source, at + LOCAL_HEADER_BYTES, nameLength, piece);
    if (name === null) return mismatch("the archive ends inside its local header");
    for (let i = 0; i < nameLength; i++) {
      if (name[i] !== entry.nameBytes[i]) return mismatch("its local header names another file");
    }
    if (entry.method === 8 && entry.compressedSize > maxDeflatedBytes(entry.uncompressedSize)) {
      return mismatch("its compressed size is implausible for its declared size");
    }
    const body = await readExactly(source, dataStart, entry.compressedSize, piece);
    if (body === null) return mismatch("the archive ends inside its data");
    let data: Uint8Array;
    if (entry.method === 0) data = body;
    else if (entry.method === 8) {
      // Into a buffer of the declared size and no more: the vetted charge.
      try {
        data = inflateSync(body, { out: new Uint8Array(entry.uncompressedSize) });
      } catch (err) {
        return { ok: false, why: "inflate", detail: err instanceof Error ? err.message : String(err) };
      }
    } else return { ok: false, why: "inflate", detail: `unknown compression type ${entry.method}` };
    // The directory's claim against the real bytes: an inflate into a buffer
    // of the declared size drops what overflows it and has no CRC check.
    if (data.byteLength !== entry.uncompressedSize || crc32(data) !== entry.crc) {
      return mismatch("its bytes do not match the directory's length and CRC-32");
    }
    return { ok: true, data };
  };

  let manifest: WorkspaceExportManifest | null = null;
  const manifestEntry = admitted.get(WORKSPACE_EXPORT_MANIFEST_PATH);
  if (manifestEntry !== undefined) {
    const read = await readEntry(manifestEntry);
    if (!read.ok) return read.why === "inflate" ? notZip(read.detail) : badManifest();
    manifest = readManifest(read.data);
    if (manifest === null) return badManifest();
    admitted.delete(WORKSPACE_EXPORT_MANIFEST_PATH);
  }

  const files = [...admitted.values()]
    .map((entry) => ({ path: entry.name, bytes: entry.uncompressedSize }))
    .sort(byPath);
  skipped.sort(byPath);
  if (files.length === 0) return emptyArchive();
  return {
    ok: true,
    value: {
      manifest,
      files,
      skipped,
      read: async (path) => {
        const entry = admitted.get(path);
        if (entry === undefined) throw new Error(`workspace archive: "${path}" is not a listed entry`);
        const read = await readEntry(entry);
        return read.ok ? read.data : null;
      },
    },
  };
}

function readManifest(bytes: Uint8Array): WorkspaceExportManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!isWorkspaceExportManifest(parsed)) return null;
  return parsed;
}

/** The manifest guard: shape and discriminators, nothing about the files it lists. */
export function isWorkspaceExportManifest(value: unknown): value is WorkspaceExportManifest {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v["format"] !== WORKSPACE_EXPORT_FORMAT || v["version"] !== WORKSPACE_EXPORT_MANIFEST_VERSION) return false;
  if (typeof v["workspaceId"] !== "string" || typeof v["workspaceName"] !== "string") return false;
  if (typeof v["versionId"] !== "string" || typeof v["exportedAt"] !== "string") return false;
  if (!Array.isArray(v["files"])) return false;
  return v["files"].every(
    (f) =>
      typeof f === "object" &&
      f !== null &&
      typeof (f as Record<string, unknown>)["path"] === "string" &&
      typeof (f as Record<string, unknown>)["bytes"] === "number" &&
      typeof (f as Record<string, unknown>)["sha256"] === "string"
  );
}

/**
 * The download name for an export: the workspace name reduced to
 * `[a-z0-9-]`, the first twelve characters of the version, `.zip`. Never the
 * raw name — it lands in a Content-Disposition header.
 */
export function workspaceExportFileName(workspaceName: string, versionId: string): string {
  const slug = workspaceName
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const version = versionId.replace(/[^a-z0-9]/giu, "").slice(0, 12);
  return `${slug === "" ? "workspace" : slug}${version === "" ? "" : `-${version}`}.zip`;
}
