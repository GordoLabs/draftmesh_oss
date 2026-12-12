import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OptionalPdfFontProvider } from "@draftmesh/engine/export/pdf-font-provider";
import {
  PDF_FONT_ASSETS, PDF_FONT_MANIFEST_DIGEST, PDF_FONT_MANIFEST_JSON, pdfFontAsset,
} from "@draftmesh/engine/export/pdf-font-manifest";
import type { OptionalPdfFontFamily, PdfFontAsset } from "@draftmesh/engine/export/pdf-font-manifest";
import { importOptional } from "@draftmesh/platform/optional-module";

export const PDF_FONT_PACK_APPROX_MB = 19;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const LOCK_WAIT_MS = 30_000;
const STALE_LOCK_MS = 10 * 60_000;
const ALLOWED_URLS = new Set(PDF_FONT_ASSETS.map((asset) => asset.url));
const MANIFEST_BYTES = Buffer.byteLength(PDF_FONT_MANIFEST_JSON);

type PdfFontValidator = (family: OptionalPdfFontFamily, bytes: Uint8Array) => void;

/**
 * The renderer's font check, loaded on first use (Phase 7): it lives in the PDF
 * renderer, which imports pdfkit, an OPTIONAL package of the published bundle.
 * Rejects with OptionalModuleMissingError when pdfkit is not installed.
 */
async function loadPdfFontValidator(): Promise<PdfFontValidator> {
  const renderer = await importOptional("pdfkit", "PDF export", () => import("@draftmesh/engine/export/pdf-renderer"));
  return renderer.validateOptionalPdfFont;
}

export interface PdfFontPackStatus { installed: boolean; dir: string; digest: string }

export function pdfFontPackDir(stateDir: string): string {
  return join(stateDir, "pdf-fonts", PDF_FONT_MANIFEST_DIGEST);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Refuse links/non-files and read at most the manifest-pinned byte count. */
async function readExactRegular(path: string, expectedBytes: number): Promise<Buffer | null> {
  try {
    const linkStat = await lstat(path);
    if (!linkStat.isFile() || linkStat.size !== expectedBytes) return null;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== expectedBytes) return null;
      const bytes = Buffer.allocUnsafe(expectedBytes);
      let offset = 0;
      while (offset < expectedBytes) {
        const part = await handle.read(bytes, offset, expectedBytes - offset, offset);
        if (part.bytesRead === 0) return null;
        offset += part.bytesRead;
      }
      const extra = Buffer.allocUnsafe(1);
      if ((await handle.read(extra, 0, 1, expectedBytes)).bytesRead !== 0) return null;
      const after = await handle.stat();
      if (after.size !== expectedBytes || after.ino !== opened.ino || after.mtimeMs !== opened.mtimeMs) return null;
      return bytes;
    } finally { await handle.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return null;
    throw error;
  }
}

async function checkedManifest(dir: string): Promise<Buffer | null> {
  const bytes = await readExactRegular(join(dir, "manifest.json"), MANIFEST_BYTES);
  return bytes !== null && bytes.equals(Buffer.from(PDF_FONT_MANIFEST_JSON)) ? bytes : null;
}

async function checkedAsset(dir: string, asset: PdfFontAsset, validateFont: boolean): Promise<Buffer | null> {
  const bytes = await readExactRegular(join(dir, asset.filename), asset.bytes);
  if (bytes === null || sha256(bytes) !== asset.sha256) return null;
  if (validateFont && asset.family !== "license") (await loadPdfFontValidator())(asset.family, bytes);
  return bytes;
}

async function validPack(dir: string): Promise<boolean> {
  try {
    if (await checkedManifest(dir) === null) return false;
    for (const asset of PDF_FONT_ASSETS) {
      if (await checkedAsset(dir, asset, asset.family !== "license") === null) return false;
    }
    return true;
  } catch { return false; }
}

export async function readPdfFontPackStatus(stateDir: string): Promise<PdfFontPackStatus> {
  const dir = pdfFontPackDir(stateDir);
  return { installed: await validPack(dir), dir, digest: PDF_FONT_MANIFEST_DIGEST };
}

async function boundedDownload(
  asset: PdfFontAsset, fetchImpl: typeof fetch, timeoutMs: number, validateFont: PdfFontValidator,
): Promise<Buffer> {
  if (!ALLOWED_URLS.has(asset.url)) throw new Error(`PDF font URL is not allowlisted: ${asset.url}`);
  const response = await fetchImpl(asset.url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`PDF font download failed (${response.status}) for ${asset.filename}`);
  if (response.body === null) throw new Error(`PDF font download returned no body for ${asset.filename}`);
  const bytes = Buffer.allocUnsafe(asset.bytes);
  const reader = response.body.getReader();
  let offset = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    if (offset + part.value.byteLength > asset.bytes) {
      await reader.cancel();
      throw new Error(`PDF font download exceeded its pinned size for ${asset.filename}`);
    }
    bytes.set(part.value, offset);
    offset += part.value.byteLength;
  }
  if (offset !== asset.bytes) throw new Error(`PDF font download was incomplete for ${asset.filename}`);
  if (sha256(bytes) !== asset.sha256) throw new Error(`PDF font checksum mismatch for ${asset.filename}`);
  if (asset.family !== "license") validateFont(asset.family, bytes);
  return bytes;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireInstallLock(parent: string, waitMs: number, staleMs: number): Promise<() => Promise<void>> {
  const lock = join(parent, ".install-lock");
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      await mkdir(lock);
      try { await writeFile(join(lock, "owner"), token, { mode: 0o600 }); }
      catch (error) { await rm(lock, { recursive: true, force: true }); throw error; }
      return async () => {
        try {
          const owner = await readExactRegular(join(lock, "owner"), Buffer.byteLength(token));
          if (owner?.toString() === token) await rm(lock, { recursive: true, force: true });
        } catch { /* Never remove a replacement lock. */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stat = await lstat(lock);
        if (!stat.isDirectory()) throw new Error(`PDF font install lock is not a directory: ${lock}`);
        if (Date.now() >= deadline && Date.now() - stat.mtimeMs > staleMs) {
          throw new Error(
            `Timed out waiting for another PDF font installer; the lock appears stale. ` +
            `Confirm no installer is running, remove ${lock}, and retry`,
          );
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
        continue;
      }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for another PDF font installer");
      await delay(Math.min(50, Math.max(1, deadline - Date.now())));
    }
  }
}

const installs = new Map<string, Promise<PdfFontPackStatus>>();

/** Explicit, bounded install. PDF export never calls this or the network. */
export function installPdfFontPack(options: {
  stateDir: string; fetchImpl?: typeof fetch; timeoutMs?: number; lockWaitMs?: number; staleLockMs?: number;
}): Promise<PdfFontPackStatus> {
  const dir = pdfFontPackDir(options.stateDir);
  const existing = installs.get(dir);
  if (existing !== undefined) return existing;
  const operation = (async () => {
    // Without pdfkit there is no PDF export to install fonts for: refuse before any network access.
    const validateFont = await loadPdfFontValidator();
    if (await validPack(dir)) return { installed: true, dir, digest: PDF_FONT_MANIFEST_DIGEST };
    const parent = dirname(dir);
    // Issue #1085: a state dir this creates (a fresh machine) is private.
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const release = await acquireInstallLock(parent, options.lockWaitMs ?? LOCK_WAIT_MS, options.staleLockMs ?? STALE_LOCK_MS);
    try {
      // A competing process may have completed while this one waited. Never
      // rename or replace a valid immutable generation.
      if (await validPack(dir)) return { installed: true, dir, digest: PDF_FONT_MANIFEST_DIGEST };
      const staging = await mkdtemp(join(parent, ".install-"));
      const candidate = join(staging, "pack");
      let movedInvalid = false;
      let activated = false;
      try {
        await mkdir(candidate);
        for (const asset of PDF_FONT_ASSETS) {
          const bytes = await boundedDownload(
            asset, options.fetchImpl ?? fetch, options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS, validateFont,
          );
          await writeFile(join(candidate, asset.filename), bytes, { mode: 0o644 });
        }
        await writeFile(join(candidate, "manifest.json"), PDF_FONT_MANIFEST_JSON, { mode: 0o644 });
        if (!await validPack(candidate)) throw new Error("Staged PDF font pack failed validation");
        if (await validPack(dir)) return { installed: true, dir, digest: PDF_FONT_MANIFEST_DIGEST };
        const backup = join(staging, "invalid-previous");
        try { await rename(dir, backup); movedInvalid = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        try {
          await rename(candidate, dir);
          activated = true;
        } catch (error) {
          if (movedInvalid) { await rename(backup, dir); movedInvalid = false; }
          throw error;
        }
        return { installed: true, dir, digest: PDF_FONT_MANIFEST_DIGEST };
      } finally {
        if (activated || !movedInvalid) await rm(staging, { recursive: true, force: true });
      }
    } finally { await release(); }
  })().finally(() => installs.delete(dir));
  installs.set(dir, operation);
  return operation;
}

async function packStamp(dir: string): Promise<string | null> {
  try {
    const manifest = await lstat(join(dir, "manifest.json"));
    if (!manifest.isFile() || manifest.isSymbolicLink() || manifest.size !== MANIFEST_BYTES) return null;
    const parts = [`${manifest.dev}:${manifest.ino}:${manifest.mtimeMs}:${manifest.ctimeMs}`];
    // Metadata only: keep per-family font bytes lazy, while refusing to use a
    // generation whose manifest, licenses, or other family has disappeared.
    for (const expected of PDF_FONT_ASSETS) {
      const asset = await lstat(join(dir, expected.filename));
      if (!asset.isFile() || asset.isSymbolicLink() || asset.size !== expected.bytes) return null;
      parts.push(`${asset.dev}:${asset.ino}:${asset.mtimeMs}:${asset.ctimeMs}`);
    }
    return parts.join("|");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Reads only the requested family; generation changes invalidate positive cache entries. */
export function createInstalledPdfFontProvider(stateDir: string): OptionalPdfFontProvider {
  const cache = new Map<OptionalPdfFontFamily, { stamp: string; bytes: Buffer }>();
  const inflight = new Map<OptionalPdfFontFamily, { stamp: string; promise: Promise<Uint8Array | null> }>();
  return {
    async load(family) {
      const dir = pdfFontPackDir(stateDir);
      try {
        const stamp = await packStamp(dir);
        if (stamp === null || await checkedManifest(dir) === null) {
          cache.delete(family); inflight.delete(family); return null;
        }
        const hit = cache.get(family);
        if (hit?.stamp === stamp) return hit.bytes;
        const pending = inflight.get(family);
        if (pending?.stamp === stamp) return pending.promise;
        const promise = (async (): Promise<Uint8Array | null> => {
          const bytes = await checkedAsset(dir, pdfFontAsset(family), true);
          if (bytes === null || await packStamp(dir) !== stamp) return null;
          cache.set(family, { stamp, bytes });
          return bytes;
        })().catch(() => null).finally(() => {
          if (inflight.get(family)?.promise === promise) inflight.delete(family);
        });
        inflight.set(family, { stamp, promise });
        return promise;
      } catch { cache.delete(family); inflight.delete(family); return null; }
    },
  };
}
