// @vitest-environment node
// Issue #473 (spec D8): uploadImageAsset — the image PUT behind paste / drop /
// the toolbar's Image button. Pure module tests, no DOM.
//
// Covered:
//   - URL + body: PUT to the doc route under `<doc dir>/images/`, body
//     `{ contentBase64, baseVersionId: "" }` with the exact base64 of the bytes
//   - naming: sanitize, extension from MIME, root doc → `images/<name>`
//   - generic clipboard names fall back to `pasted-YYYYMMDD-HHMMSS` (local time)
//   - collision: base_required walks -2, -3, … and never overwrites
//   - the walk stops at -20 with a message
//   - unsupported types (incl. SVG) send nothing
//   - failure copy: payload_too_large, bad_request detail, unreachable

import { describe, expect, it, vi } from "vitest";
import { classifyError } from "@draftmesh/contracts";

import type { DaemonRequest } from "../src/connection/connection-store";
import {
  imageFilesFromPaste,
  waitUntil,
  bytesToBase64,
  IMAGE_UPLOAD_ACCEPT,
  imageUploadFileName,
  sanitizeImageBaseName,
  uploadImageAsset,
} from "../src/workspaces/asset-upload";
import { baseRequiredResponse, docSaveResponse, payloadTooLargeResponse } from "./helpers";

const WS = "01WSUPLOAD000000000000000";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
const FIXED_NOW = (): Date => new Date(2026, 8, 24, 7, 5, 9); // local 2026-09-24 07:05:09

interface Call {
  path: string;
  method: string | undefined;
  body: string | undefined;
}

function stub(responses: Array<() => Response | Promise<Response>>): { request: DaemonRequest; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const request = vi.fn<DaemonRequest>(async (path, init) => {
    calls.push({ path, method: init?.method, body: init?.body });
    const next = responses[i++];
    if (next === undefined) throw new Error(`unexpected request #${i} ${path}`);
    return next();
  });
  return { request, calls };
}

function png(name: string | undefined, bytes: Uint8Array<ArrayBuffer> = PNG_BYTES, type = "image/png"): File | Blob {
  return name === undefined ? new Blob([bytes], { type }) : new File([bytes], name, { type });
}

function bodyOf(call: Call | undefined): { contentBase64: string; baseVersionId: string } {
  if (call?.body === undefined) throw new Error("no body");
  return JSON.parse(call.body) as { contentBase64: string; baseVersionId: string };
}

describe("uploadImageAsset — request shape", () => {
  it("PUTs the base64 bytes with an empty base under <doc dir>/images/ and returns relative markdown", async () => {
    const { request, calls } = stub([() => docSaveResponse("v1", "h1")]);
    const result = await uploadImageAsset({
      request,
      ws: WS,
      docPath: "guides/setup/intro.md",
      file: png("Diagram One.png"),
      now: FIXED_NOW,
    });

    expect(result).toEqual({
      ok: true,
      assetPath: "guides/setup/images/diagram-one.png",
      markdown: "![diagram-one](images/diagram-one.png)",
      src: "images/diagram-one.png",
      alt: "diagram-one",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.path).toBe(`/v1/workspaces/${WS}/docs/guides/setup/images/diagram-one.png`);
    const body = bodyOf(calls[0]);
    expect(body.baseVersionId).toBe("");
    expect(body.contentBase64).toBe("iVBORw0KGgoA/w==");
    expect(body.contentBase64).toBe(Buffer.from(PNG_BYTES).toString("base64"));
  });

  it("a root document writes to images/<name>", async () => {
    const { request, calls } = stub([() => docSaveResponse()]);
    const result = await uploadImageAsset({ request, ws: WS, docPath: "README.md", file: png("a.png") });
    expect(result.ok && result.assetPath).toBe("images/a.png");
    expect(calls[0]?.path).toBe(`/v1/workspaces/${WS}/docs/images/a.png`);
  });

  it("takes the extension from the MIME type, not the name", async () => {
    const { request, calls } = stub([() => docSaveResponse()]);
    const result = await uploadImageAsset({
      request,
      ws: WS,
      docPath: "d.md",
      file: png("Holiday.PNG", PNG_BYTES, "image/jpeg"),
    });
    expect(result.ok && result.markdown).toBe("![holiday](images/holiday.jpg)");
    expect(calls[0]?.path).toBe(`/v1/workspaces/${WS}/docs/images/holiday.jpg`);
  });

  it("encodes large files in chunks, byte-exact", async () => {
    const big = new Uint8Array(200_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 256;
    expect(bytesToBase64(big)).toBe(Buffer.from(big).toString("base64"));
    const { request, calls } = stub([() => docSaveResponse()]);
    await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("big.png", big) });
    expect(bodyOf(calls[0]).contentBase64).toBe(Buffer.from(big).toString("base64"));
  });
});

describe("naming", () => {
  it("sanitizes: lowercase, [a-z0-9._-] only, collapsed, trimmed", () => {
    expect(sanitizeImageBaseName("Screenshot 2026-09-24 at 10.00.00.png")).toBe("screenshot-2026-09-24-at-10.00.00");
    expect(sanitizeImageBaseName("  --Été//Photo__(1)..PNG ")).toBe("t-photo__-1");
    expect(sanitizeImageBaseName("../../etc/passwd")).toBe("etc-passwd");
    expect(sanitizeImageBaseName("日本.png")).toBe("");
  });

  it("generic or missing names fall back to pasted-YYYYMMDD-HHMMSS in local time", () => {
    for (const generic of [undefined, "", "image", "image.png", "Image.PNG", "blob", "日本.png"]) {
      expect(imageUploadFileName(generic, "png", FIXED_NOW)).toBe("pasted-20260924-070509.png");
    }
    expect(imageUploadFileName("chart.png", "png", FIXED_NOW)).toBe("chart.png");
  });

  it("a clipboard paste (image.png) uploads under the pasted- name", async () => {
    const { request, calls } = stub([() => docSaveResponse()]);
    const result = await uploadImageAsset({ request, ws: WS, docPath: "notes/a.md", file: png("image.png"), now: FIXED_NOW });
    expect(result.ok && result.markdown).toBe("![pasted-20260924-070509](images/pasted-20260924-070509.png)");
    expect(calls[0]?.path).toBe(`/v1/workspaces/${WS}/docs/notes/images/pasted-20260924-070509.png`);
  });

  it("the picker accepts exactly the writable types", () => {
    expect(IMAGE_UPLOAD_ACCEPT).toBe("image/png,image/jpeg,image/gif,image/webp");
  });
});

describe("collisions", () => {
  it("base_required retries -2, -3 … and never overwrites", async () => {
    const { request, calls } = stub([
      () => baseRequiredResponse(),
      () => baseRequiredResponse(),
      () => docSaveResponse(),
    ]);
    const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("logo.png") });
    expect(calls.map((c) => c.path)).toEqual([
      `/v1/workspaces/${WS}/docs/images/logo.png`,
      `/v1/workspaces/${WS}/docs/images/logo-2.png`,
      `/v1/workspaces/${WS}/docs/images/logo-3.png`,
    ]);
    // Every attempt is a create — none carries a base.
    for (const call of calls) expect(bodyOf(call).baseVersionId).toBe("");
    expect(result).toMatchObject({ ok: true, assetPath: "images/logo-3.png", markdown: "![logo-3](images/logo-3.png)" });
  });

  it("stops at -20 with a message", async () => {
    const { request, calls } = stub(Array.from({ length: 25 }, () => () => baseRequiredResponse()));
    const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("logo.png") });
    expect(calls).toHaveLength(20);
    expect(calls.at(-1)?.path).toBe(`/v1/workspaces/${WS}/docs/images/logo-20.png`);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toMatch(/logo\.png through logo-20\.png/);
  });
});

describe("refusals and failures", () => {
  it("an unsupported type (SVG, BMP) sends nothing", async () => {
    for (const type of ["image/svg+xml", "image/bmp", "text/plain"]) {
      const { request, calls } = stub([]);
      const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("x.svg", PNG_BYTES, type) });
      expect(calls).toHaveLength(0);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toMatch(/only PNG, JPEG, GIF and WebP/);
    }
  });

  it("payload_too_large says the limit in image terms", async () => {
    const { request } = stub([() => payloadTooLargeResponse(5)]);
    const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("huge.png") });
    expect(result).toEqual({ ok: false, message: "Couldn’t upload “huge.png”: The image is larger than the 5 MB limit." });
  });

  it("bad_request surfaces the daemon's detail", async () => {
    const policy = classifyError("bad_request");
    const { request } = stub([
      () =>
        new Response(
          JSON.stringify({
            code: "bad_request",
            action: policy.action,
            message: "That request was rejected — sending it again unchanged won't help.",
            retryable: false,
            detail: "The file's bytes are not a PNG image",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        ),
    ]);
    const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("fake.png") });
    expect(result).toEqual({ ok: false, message: "Couldn’t upload “fake.png”: The file's bytes are not a PNG image." });
  });

  it("forbidden without detail renders the envelope message", async () => {
    const policy = classifyError("forbidden");
    const { request } = stub([
      () =>
        new Response(
          JSON.stringify({ code: "forbidden", action: policy.action, message: "You don't have access to do that", retryable: false }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        ),
    ]);
    const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png("a.png") });
    expect(result).toEqual({ ok: false, message: "Couldn’t upload “a.png”: You don't have access to do that." });
  });

  it("a transport failure reads as unreachable; the promise never rejects", async () => {
    const request = vi.fn<DaemonRequest>(async () => {
      throw new TypeError("network down");
    });
    const result = await uploadImageAsset({ request, ws: WS, docPath: "d.md", file: png(undefined) });
    expect(result).toEqual({ ok: false, message: "Couldn’t upload the image: Can’t reach DraftMesh right now." });
  });
});

// #473 verify rounds: which pastes upload, and the post-lock settle step.
describe("imageFilesFromPaste", () => {
  const png = (): File => new File([new Uint8Array([0x89, 0x50])], "cat.png", { type: "image/png" });
  function clipboard(files: File[], data: Record<string, string>): DataTransfer {
    const list = Object.assign([...files], { item: (i: number) => files[i] ?? null });
    return {
      files: list as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      types: ["Files", ...Object.keys(data)],
      getData: (type: string) => data[type] ?? "",
    } as unknown as DataTransfer;
  }

  it("uploads a screenshot (no text) and an image copy whose text only labels it", () => {
    expect(imageFilesFromPaste(clipboard([png()], {}))).toHaveLength(1);
    // Firefox "Copy Image": the image URL rides as text/plain beside an <img>.
    expect(
      imageFilesFromPaste(
        clipboard([png()], { "text/plain": "https://example.com/cat.png", "text/html": '<img src="https://example.com/cat.png">' })
      )
    ).toHaveLength(1);
    // A Finder copy of the file: its name as text/plain — spaces and all, one per line.
    expect(imageFilesFromPaste(clipboard([png()], { "text/plain": "cat.png" }))).toHaveLength(1);
    expect(
      imageFilesFromPaste(clipboard([png()], { "text/plain": "Screenshot 2026-09-24 at 10.12.33\u202fAM.png" }))
    ).toHaveLength(1);
    expect(imageFilesFromPaste(clipboard([png()], { "text/plain": "a.png\nb b.jpg" }))).toHaveLength(1);
  });

  it("leaves real text to the normal paste, even with a bitmap beside it", () => {
    expect(imageFilesFromPaste(clipboard([png()], { "text/plain": "A1\tB1\nA2\tB2" }))).toEqual([]);
    expect(imageFilesFromPaste(clipboard([png()], { "text/plain": "Quarterly revenue" }))).toEqual([]);
    expect(imageFilesFromPaste(clipboard([png()], { "text/plain": "Revenue" }))).toEqual([]);
    // Text copied from an app that puts a bitmap beside it: HTML, but no <img>.
    expect(
      imageFilesFromPaste(
        clipboard([png()], { "text/plain": "https://example.com/pricing", "text/html": "<p class=MsoNormal>https://example.com/pricing</p>" })
      )
    ).toEqual([]);
    expect(imageFilesFromPaste(clipboard([png()], { "text/plain": "logo.png", "text/html": "<p>logo.png</p>" }))).toEqual([]);
    // One spreadsheet cell holding a URL is still a table.
    expect(
      imageFilesFromPaste(
        clipboard([png()], { "text/plain": "https://example.com", "text/html": "<table><tr><td>https://example.com</td></tr></table>" })
      )
    ).toEqual([]);
  });
});

describe("waitUntil", () => {
  it("returns at once when already ready", async () => {
    await expect(waitUntil(() => true, () => false, 1000, 5)).resolves.toBe(true);
  });

  it("after a lock clears, refuses if the placeholder goes during the settle step", async () => {
    let ready = false;
    let gone = false;
    setTimeout(() => {
      ready = true;
      // The re-projection lands one step later and drops the placeholder.
      setTimeout(() => (gone = true), 2);
    }, 12);
    await expect(waitUntil(() => ready, () => gone, 1000, 10)).resolves.toBe(false);
  });

  it("after a lock clears, inserts once the state holds for a step", async () => {
    let ready = false;
    setTimeout(() => (ready = true), 12);
    await expect(waitUntil(() => ready, () => false, 1000, 10)).resolves.toBe(true);
  });

  it("gives up at the deadline", async () => {
    await expect(waitUntil(() => false, () => false, 30, 10)).resolves.toBe(false);
  });
});
