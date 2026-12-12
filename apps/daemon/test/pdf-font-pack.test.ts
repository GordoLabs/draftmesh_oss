import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createInstalledPdfFontProvider, installPdfFontPack, pdfFontPackDir, readPdfFontPackStatus,
} from "../src/export/pdf-font-pack.js";
import {
  PDF_FONT_ASSETS, PDF_FONT_MANIFEST_JSON, pdfFontAsset,
} from "@draftmesh/engine/export/pdf-font-manifest";

const roots: string[] = [];
const FIXTURE_DIR = "/tmp/dm694-fonts";
const hasVerifiedFixtures = existsSync(join(FIXTURE_DIR, "NotoSansCJKjp-Regular.otf")) &&
  existsSync(join(FIXTURE_DIR, "NotoEmoji[wght].ttf"));
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dm-pdf-fonts-")); roots.push(root); return root;
}
function fixtureName(id: string, filename: string): string {
  return id === "noto-cjk-license" ? "OFL-CJK.txt" : id === "noto-emoji-license" ? "OFL-Emoji.txt" : filename;
}
async function fixtureBytes(id: string, filename: string): Promise<Buffer> {
  return readFile(join(FIXTURE_DIR, fixtureName(id, filename)));
}
async function writeVerifiedPack(stateDir: string): Promise<string> {
  const dir = pdfFontPackDir(stateDir);
  await mkdir(dir, { recursive: true });
  for (const asset of PDF_FONT_ASSETS) {
    await copyFile(join(FIXTURE_DIR, fixtureName(asset.id, asset.filename)), join(dir, asset.filename));
  }
  await writeFile(join(dir, "manifest.json"), PDF_FONT_MANIFEST_JSON);
  return dir;
}
function verifiedFetch(compressedHeaders = false): typeof fetch {
  return vi.fn<typeof fetch>(async (input) => {
    const asset = PDF_FONT_ASSETS.find((candidate) => candidate.url === String(input));
    if (asset === undefined) return new Response(null, { status: 404 });
    const bytes = await fixtureBytes(asset.id, asset.filename);
    return new Response(Uint8Array.from(bytes), {
      status: 200,
      headers: compressedHeaders
        ? { "content-encoding": "gzip", "content-length": String(Math.max(1, Math.floor(bytes.byteLength / 2))) }
        : { "content-length": String(bytes.byteLength) },
    });
  });
}

describe("optional PDF font pack", () => {
  it("treats absent, oversized and symlinked pack files as unavailable without network access", async () => {
    const stateDir = await scratch();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect((await readPdfFontPackStatus(stateDir)).installed).toBe(false);
    const provider = createInstalledPdfFontProvider(stateDir);
    expect(await provider.load("cjk")).toBeNull();
    const dir = pdfFontPackDir(stateDir);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "manifest.json"), PDF_FONT_MANIFEST_JSON + "x".repeat(1024 * 1024));
    expect(await provider.load("cjk")).toBeNull();
    await rm(join(dir, "manifest.json"));
    const target = join(stateDir, "manifest-target");
    await writeFile(target, PDF_FONT_MANIFEST_JSON);
    await symlink(target, join(dir, "manifest.json"));
    expect(await provider.load("cjk")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("refuses redirects, oversized streams, interrupted bodies and checksum changes", async () => {
    const redirectState = await scratch();
    let requested = "";
    const redirect = vi.fn<typeof fetch>(async (input) => {
      requested = String(input);
      return new Response(null, { status: 302, headers: { location: "https://example.com/font" } });
    });
    await expect(installPdfFontPack({ stateDir: redirectState, fetchImpl: redirect })).rejects.toThrow("download failed");
    expect(requested).toBe(PDF_FONT_ASSETS[0]!.url);

    const asset = PDF_FONT_ASSETS[0]!;
    const overflowState = await scratch();
    const overflow = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(asset.bytes + 1), {
      status: 200, headers: { "content-encoding": "gzip", "content-length": "1" },
    }));
    await expect(installPdfFontPack({ stateDir: overflowState, fetchImpl: overflow })).rejects.toThrow("exceeded");

    const interruptedState = await scratch();
    const interrupted = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(1), {
        status: 200, headers: { "content-encoding": "gzip", "content-length": "1" },
      }));
    await expect(installPdfFontPack({ stateDir: interruptedState, fetchImpl: interrupted })).rejects.toThrow("incomplete");

    const changedState = await scratch();
    const changed = vi.fn<typeof fetch>(async () =>
      new Response(new Uint8Array(asset.bytes), {
        status: 200, headers: { "content-encoding": "gzip", "content-length": "1" },
      }));
    await expect(installPdfFontPack({ stateDir: changedState, fetchImpl: changed })).rejects.toThrow("checksum");
  });

  it("waits boundedly behind another process lock without downloading or moving its generation", async () => {
    const stateDir = await scratch();
    const parent = dirname(pdfFontPackDir(stateDir));
    await mkdir(join(parent, ".install-lock"), { recursive: true });
    await writeFile(join(parent, ".install-lock", "owner"), "other-process");
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(installPdfFontPack({ stateDir, fetchImpl, lockWaitMs: 5 }))
      .rejects.toThrow("Timed out waiting for another PDF font installer");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await readPdfFontPackStatus(stateDir)).installed).toBe(false);
  });
});

describe.skipIf(!hasVerifiedFixtures)("optional PDF font pack with verified immutable fixtures", () => {
  it("installs decoded gzip responses whose content-length describes compressed bytes", async () => {
    const stateDir = await scratch();
    const fetchImpl = verifiedFetch(true);
    await expect(installPdfFontPack({ stateDir, fetchImpl })).resolves.toMatchObject({ installed: true });
    await expect(readPdfFontPackStatus(stateDir)).resolves.toMatchObject({ installed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(PDF_FONT_ASSETS.length);
  });

  it("serializes concurrent installs and never replaces an already-valid generation", async () => {
    const stateDir = await scratch();
    const fetchImpl = verifiedFetch();
    const first = installPdfFontPack({ stateDir, fetchImpl });
    const second = installPdfFontPack({ stateDir, fetchImpl });
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({ installed: true });
    expect(fetchImpl).toHaveBeenCalledTimes(PDF_FONT_ASSETS.length);
    const before = await lstat(pdfFontPackDir(stateDir));
    await installPdfFontPack({ stateDir, fetchImpl });
    const after = await lstat(pdfFontPackDir(stateDir));
    expect(after.ino).toBe(before.ino);
    expect(fetchImpl).toHaveBeenCalledTimes(PDF_FONT_ASSETS.length);
  });

  it("never steals a stale-looking lock or mutates the generation it protects", async () => {
    const stateDir = await scratch();
    const dir = pdfFontPackDir(stateDir);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "manifest.json"), "corrupt");
    const lock = join(dirname(dir), ".install-lock");
    await mkdir(lock);
    await writeFile(join(lock, "owner"), "live-installer");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const fetchImpl = verifiedFetch();
    await expect(installPdfFontPack({
      stateDir, fetchImpl, staleLockMs: 10, lockWaitMs: 5,
    })).rejects.toThrow(`Confirm no installer is running, remove ${lock}, and retry`);
    expect(await readFile(join(lock, "owner"), "utf8")).toBe("live-installer");
    expect(await readFile(join(dir, "manifest.json"), "utf8")).toBe("corrupt");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("coalesces cold family loads and invalidates positive cache on removal and replacement", async () => {
    const stateDir = await scratch();
    const dir = await writeVerifiedPack(stateDir);
    const provider = createInstalledPdfFontProvider(stateDir);
    const [a, b] = await Promise.all([provider.load("emoji"), provider.load("emoji")]);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    await rm(dir, { recursive: true, force: true });
    expect(await provider.load("emoji")).toBeNull();
    await writeVerifiedPack(stateDir);
    const replaced = await provider.load("emoji");
    expect(replaced).not.toBeNull();
    expect(replaced).not.toBe(a);
  });
});
