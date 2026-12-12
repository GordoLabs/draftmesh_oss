// Image upload for the editing surfaces (issue #473, spec D8).
//
// uploadImageAsset({ request, ws, docPath, file }) →
//   PUT /v1/workspaces/{ws}/docs/<doc dir>/images/<name>
//   body `{ contentBase64, baseVersionId: "" }`.
//
// The empty base is the CREATE verb, exactly as for doc-create.ts: against a
// free path it commits the image; against an occupied one the daemon refuses
// with `base_required` and nothing is overwritten. That refusal is how a name
// collision shows up here, so the helper walks `name-2.png`, `name-3.png`, …
// up to `-20` — never overwriting, never reading anything back.
//
// Deliberately NOT routed through docSaveStore: that state machine belongs to
// the OPEN document's autosave, and an image is a different file.
//
// The returned `markdown` is RELATIVE to the document (`![alt](images/x.png)`)
// so the link keeps working if the folder moves with its images. Names are
// sanitized to `[a-z0-9._-]`, so the link never needs escaping.
//
// Never rejects: every failure comes back as `{ ok: false, message }` in the
// app's existing envelope copy (detail when the daemon sent one, else the
// message), prefixed with what the surface was doing.

import { isErrorEnvelope, type ErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { resolveDocPath } from "../ui/doc-links";
import { docSavePath, parseSaveBody } from "./doc-save-store";

/** MIME type → the one extension the upload writes. SVG is deliberately absent (not writable). */
export const IMAGE_UPLOAD_TYPES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** `accept` value for a file picker offering exactly the uploadable types. */
export const IMAGE_UPLOAD_ACCEPT = Object.keys(IMAGE_UPLOAD_TYPES).join(",");

/** The folder (relative to the document) images are written into. */
export const IMAGE_UPLOAD_DIR = "images";

/** Highest collision suffix tried (`name-2` … `name-20`) before giving up. */
export const IMAGE_UPLOAD_MAX_SUFFIX = 20;

/** The subset of `File` the helper reads — a plain `Blob` (no name) is fine too. */
export type ImageUploadFile = Blob & { readonly name?: string };

export type ImageUploadResult =
  | {
      ok: true;
      /** Workspace-relative path the image was written to. */
      assetPath: string;
      /** The markdown to insert: `![alt](images/name.png)`. */
      markdown: string;
      /** The document-relative link target inside `markdown` (`images/name.png`). */
      src: string;
      /** The alt text inside `markdown`. */
      alt: string;
    }
  | { ok: false; message: string };

/** What the editing surfaces are handed: upload one file for the open document. */
export type ImageUploader = (file: ImageUploadFile) => Promise<ImageUploadResult>;

export interface UploadImageAssetArgs {
  request: DaemonRequest;
  ws: string;
  /** Workspace-relative path of the document the image is for. */
  docPath: string;
  file: ImageUploadFile;
  /** Clock for the `pasted-YYYYMMDD-HHMMSS` fallback name (default `new Date()`). */
  now?: () => Date;
  /** Abort each PUT after this many ms (default 30000 — the body is up to 5 MB). */
  timeoutMs?: number;
}

/** Is this a file the upload accepts? (By MIME type — the name's extension is not trusted.) */
export function isUploadableImageType(type: string): boolean {
  return Object.hasOwn(IMAGE_UPLOAD_TYPES, type.toLowerCase());
}

/** True for any `image/*` type — the paste/drop handlers claim these (and reject the unsupported ones with a message). */
export function isImageFile(file: { type: string }): boolean {
  return /^image\//i.test(file.type);
}

/**
 * Image files carried by a paste or drop, in order. Non-image files are
 * ignored; an empty result means "not an image paste" and the surface must
 * fall through to its normal handling.
 */
export function imageFilesFromTransfer(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const out: File[] = [];
  const files = data.files;
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i++) {
      const file = files.item(i);
      if (file && isImageFile(file)) out.push(file);
    }
    return out;
  }
  // Some browsers expose a pasted screenshot only through `items`.
  const items = data.items;
  if (items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item && item.kind === "file" && isImageFile(item)) {
        const file = item.getAsFile();
        if (file) out.push(file);
      }
    }
  }
  return out;
}

/**
 * Image files a PASTE should upload — `imageFilesFromTransfer`, except that a
 * clipboard which also carries text is a TEXT paste. Office apps (Excel cells,
 * PowerPoint text) and many others put a rendered bitmap on the clipboard
 * beside the text; claiming it would upload a picture of the table instead of
 * pasting the table (#473 verify). An IMAGE copy may carry text too, but only
 * as a label for the image itself — Firefox's "Copy Image" adds the image URL,
 * a Finder copy adds the file name — and that still uploads (#473 verify r2).
 * A screenshot carries no text at all. Drops keep the plain rule: a dragged
 * file is always the file.
 */
export function imageFilesFromPaste(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  let text = "";
  try {
    text = data.getData("text/plain");
  } catch {
    text = "";
  }
  let html = "";
  try {
    html = data.getData("text/html");
  } catch {
    html = "";
  }
  if (!isImageLabelText(text, html)) return [];
  return imageFilesFromTransfer(data);
}

/** Image files named by a clipboard label: a URL or a file name, nothing else. */
const IMAGE_LABEL_NAME_RE = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|avif)$/i;

/**
 * True when a paste's `text/plain` is empty or only LABELS the image(s):
 *  - image file names, one per line (a Finder copy; names may hold spaces —
 *    "Screenshot 2026-09-24 at 10.12.33 AM.png"), or
 *  - one whitespace-free URL (Firefox "Copy Image").
 * When the clipboard also has HTML, the text is a label only if that HTML is
 * an image (`<img>`): a browser image copy is, while text copied from an app
 * that puts a bitmap beside it (a URL or "logo.png" in a PowerPoint text box,
 * any spreadsheet `<table>`) is not — that stays a text paste (#473 verify r3).
 * Anything else — a sentence, tab-separated cells — is real text.
 */
function isImageLabelText(text: string, html: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return true;
  if (html.trim() !== "" && (!/<img[\s>]/i.test(html) || /<table[\s>]/i.test(html))) return false;
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  if (lines.every((line) => !line.includes("\t") && IMAGE_LABEL_NAME_RE.test(line))) return true;
  return !/\s/.test(trimmed) && /^(https?|file|data|blob):/i.test(trimmed);
}

/**
 * The message when an upload SUCCEEDED but its link could not be inserted —
 * the editor closed or switched surface, or stayed locked, before it landed.
 * The file exists, so say where and give the link to paste by hand rather
 * than dropping it silently (#473 verify).
 */
export function notInsertedMessage(result: { assetPath: string; markdown: string }): string {
  return `Saved the image as ${result.assetPath}, but couldn’t insert it here. Add ${result.markdown} to the document to show it.`;
}

/**
 * Resolve true once `ready()` holds, false when `gone()` does or `timeoutMs`
 * passes first. Polls — the editors expose no "lock released" event, and a
 * marker operation's lock lasts well under a second.
 */
export async function waitUntil(
  ready: () => boolean,
  gone: () => boolean,
  timeoutMs = 15000,
  stepMs = 100
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const sleep = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, stepMs));
  let waited = false;
  for (;;) {
    while (!ready()) {
      if (gone() || Date.now() >= deadline) return false;
      waited = true;
      await sleep();
    }
    if (gone()) return false;
    if (!waited) return true;
    // A lock just cleared. The surface can report ready one render BEFORE the
    // content it was locked for lands (the Editing surface unlocks, then
    // re-projects the adopted document a render later — #473 verify r2).
    // Hold for one more step: a re-projection in that gap drops the
    // placeholder (gone), and only a state that stays ready is trusted.
    await sleep();
    if (gone()) return false;
    if (ready()) return true;
    if (Date.now() >= deadline) return false;
  }
}

/** Base names a clipboard or an anonymous Blob produces — never worth keeping. */
const GENERIC_BASE_NAMES: ReadonlySet<string> = new Set(["", "image", "blob", "untitled", "clipboard"]);

/** Extensions stripped from the file's own name before the MIME-derived one is added. */
const KNOWN_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|heic|heif|avif)$/i;

/** Cap on the sanitized base name, so a long screenshot title stays a sensible path. */
const MAX_BASE_CHARS = 80;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** `pasted-YYYYMMDD-HHMMSS` in local time. */
export function pastedImageBaseName(at: Date): string {
  const date = `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}`;
  const time = `${pad2(at.getHours())}${pad2(at.getMinutes())}${pad2(at.getSeconds())}`;
  return `pasted-${date}-${time}`;
}

/**
 * Sanitize a file's own name into a base name (no extension): lowercase,
 * anything outside `[a-z0-9._-]` becomes `-`, runs collapse, and leading or
 * trailing `-`/`.` are trimmed. Returns "" when nothing usable survives.
 */
export function sanitizeImageBaseName(name: string): string {
  let base = name.trim().toLowerCase().replace(KNOWN_IMAGE_EXT_RE, "");
  base = base
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/\.+/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (base.length > MAX_BASE_CHARS) {
    base = base.slice(0, MAX_BASE_CHARS).replace(/[-.]+$/g, "");
  }
  return base;
}

/**
 * The file name (base + extension) an upload starts from. `ext` comes from
 * the MIME type; a missing or generic name ("image.png" from a paste) falls
 * back to `pasted-YYYYMMDD-HHMMSS`.
 */
export function imageUploadFileName(name: string | undefined, ext: string, now: () => Date): string {
  const base = sanitizeImageBaseName(name ?? "");
  const chosen = GENERIC_BASE_NAMES.has(base) ? pastedImageBaseName(now()) : base;
  return `${chosen}.${ext}`;
}

/** Standard, padded base64 of `bytes`, encoded in chunks (no giant argument spread). */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const chunk = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

async function readFileBytes(file: ImageUploadFile): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer());
  }
  // Older Blob implementations (some jsdom builds) lack arrayBuffer().
  return new Uint8Array(await new Response(file).arrayBuffer());
}

/** Envelope → one sentence, the way the rest of the app renders it (detail when present). */
function envelopeText(envelope: ErrorEnvelope): string {
  if (envelope.code === "payload_too_large") {
    const raw = (envelope as unknown as Record<string, unknown>)["limitMb"];
    const fromMessage = /\((\d+(?:\.\d+)?)\s*MB\)/i.exec(envelope.message)?.[1];
    const limit = typeof raw === "number" ? raw : fromMessage !== undefined ? Number(fromMessage) : null;
    if (limit !== null && Number.isFinite(limit) && limit > 0) {
      return `The image is larger than the ${limit} MB limit.`;
    }
  }
  return typeof envelope.detail === "string" && envelope.detail !== "" ? envelope.detail : envelope.message;
}

function withPeriod(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

type PutOutcome =
  | { kind: "created" }
  | { kind: "taken" }
  | { kind: "failed"; message: string };

async function putImage(
  request: DaemonRequest,
  ws: string,
  path: string,
  contentBase64: string,
  timeoutMs: number
): Promise<PutOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await request(docSavePath(ws, path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contentBase64, baseVersionId: "" }),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    return { kind: "failed", message: "Can’t reach DraftMesh right now." };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    if (isErrorEnvelope(body)) {
      if (body.code === "base_required") return { kind: "taken" };
      return { kind: "failed", message: envelopeText(body) };
    }
    return { kind: "failed", message: "DraftMesh returned an unexpected response." };
  }
  if (parseSaveBody(body) === null) {
    return { kind: "failed", message: "DraftMesh returned an unexpected response." };
  }
  return { kind: "created" };
}

/**
 * Upload one image next to `docPath` and return the markdown that links it.
 * Never rejects. An unsupported type is refused before anything is sent.
 */
export async function uploadImageAsset(args: UploadImageAssetArgs): Promise<ImageUploadResult> {
  const { request, ws, docPath, file } = args;
  const now = args.now ?? (() => new Date());
  const timeoutMs = args.timeoutMs ?? 30000;
  const label = file.name !== undefined && file.name.trim() !== "" ? `“${file.name.trim()}”` : "the image";

  const ext = IMAGE_UPLOAD_TYPES[file.type.toLowerCase()];
  if (ext === undefined) {
    return {
      ok: false,
      message: `Couldn’t upload ${label}: only PNG, JPEG, GIF and WebP images can be added.`,
    };
  }

  let contentBase64: string;
  try {
    contentBase64 = bytesToBase64(await readFileBytes(file));
  } catch {
    return { ok: false, message: `Couldn’t upload ${label}: the file could not be read.` };
  }

  const fileName = imageUploadFileName(file.name, ext, now);
  const base = fileName.slice(0, -(ext.length + 1));

  for (let attempt = 1; attempt <= IMAGE_UPLOAD_MAX_SUFFIX; attempt++) {
    const name = attempt === 1 ? fileName : `${base}-${attempt}.${ext}`;
    const src = `${IMAGE_UPLOAD_DIR}/${name}`;
    // resolveDocPath is the one rule every image surface uses to turn a
    // document-relative target into a workspace path — so the path written
    // here is exactly the path the rendered link will fetch.
    const assetPath = resolveDocPath(docPath, src);
    const outcome = await putImage(request, ws, assetPath, contentBase64, timeoutMs);
    if (outcome.kind === "created") {
      const alt = name.slice(0, -(ext.length + 1));
      return { ok: true, assetPath, markdown: `![${alt}](${src})`, src, alt };
    }
    if (outcome.kind === "failed") {
      return { ok: false, message: `Couldn’t upload ${label}: ${withPeriod(outcome.message)}` };
    }
  }
  return {
    ok: false,
    message:
      `Couldn’t upload ${label}: ${IMAGE_UPLOAD_DIR}/ already has images named ` +
      `${base}.${ext} through ${base}-${IMAGE_UPLOAD_MAX_SUFFIX}.${ext}. Rename the file and try again.`,
  };
}
