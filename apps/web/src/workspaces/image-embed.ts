// Add an uploaded image to a markdown document from the phone (issue #478,
// spec phone-image-upload-design D5/D6).
//
// embedImage({ request, ws, docPath, src, alt, after?, baseVersionId }) →
//   POST /v1/workspaces/{ws}/docs/{path}/embed-image
//   body `{ baseVersionId, src, alt, after? }` → 200 `{ versionId }`.
//
// The SERVER builds `![alt](src)` from the validated parts and places it at a
// block boundary (the end of the document, or after the block holding
// `after`). The phone never holds a buffer and never sends document text: this
// helper sends the two parts and an anchor hint, nothing else.
//
// The image FILE is uploaded first by `uploadImageAsset` (asset-upload.ts),
// unchanged; `src` and `alt` are what that call returned.
//
// Never rejects: every failure comes back as `{ ok: false, status, code?,
// message }`. `status` is 0 when the daemon could not be reached. The caller
// branches on `status` (412 → re-read once and retry) and otherwise shows
// `notInsertedMessage`, so the image is never dropped silently.

import { isErrorEnvelope } from "@draftmesh/contracts";
import { embedAnchorStarts } from "@draftmesh/engine/docs/image-embed";
import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath } from "./doc-read-store";
import type { AnchorHint } from "./selection-anchor";

export interface EmbedImageArgs {
  request: DaemonRequest;
  ws: string;
  /** Workspace-relative path of the `.md` document the image goes into. */
  docPath: string;
  /** Document-relative link target, as `uploadImageAsset` returned it (`images/x.jpg`). */
  src: string;
  /** Alt text, as `uploadImageAsset` returned it. */
  alt: string;
  /** Place the image after the block holding this passage; absent ⇒ end of document. */
  after?: AnchorHint;
  /** The document version the phone read — the per-document stale-base guard. */
  baseVersionId: string;
  /** Abort the POST after this many ms (default 15000). */
  timeoutMs?: number;
}

export type EmbedImageResult =
  | { ok: true; versionId: string }
  | { ok: false; status: number; code?: string; message: string };

/** The route, built on the same doc path every other doc sub-route uses. */
export function embedImagePath(ws: string, docPath: string): string {
  return docReadPath(ws, docPath) + "/embed-image";
}

/**
 * The error body, parsed LOOSELY. `isErrorEnvelope` accepts only codes the
 * client's contracts already know, and a newer daemon can send a code this
 * build predates (`anchor_not_found` arrived with this verb). The copy is still
 * the daemon's own sentence, so it is shown rather than a generic fallback.
 */
function looseEnvelope(body: unknown): { code: string; message: string; detail?: string } | null {
  if (isErrorEnvelope(body)) {
    return {
      code: body.code,
      message: body.message,
      ...(typeof body.detail === "string" ? { detail: body.detail } : {}),
    };
  }
  if (typeof body !== "object" || body === null) return null;
  const v = body as Record<string, unknown>;
  const code = v["code"];
  const message = v["message"];
  if (typeof code !== "string" || typeof message !== "string") return null;
  const detail = v["detail"];
  return { code, message, ...(typeof detail === "string" ? { detail } : {}) };
}

/** Envelope → one sentence, the way asset-upload.ts renders it (detail when present). */
function envelopeText(envelope: { message: string; detail?: string }): string {
  return typeof envelope.detail === "string" && envelope.detail !== "" ? envelope.detail : envelope.message;
}

const UNEXPECTED = "DraftMesh returned an unexpected response.";

/** Ask the daemon to add `![alt](src)` to the document. Never rejects. */
export async function embedImage(args: EmbedImageArgs): Promise<EmbedImageResult> {
  const { request, ws, docPath, src, alt, after, baseVersionId } = args;
  const timeoutMs = args.timeoutMs ?? 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const payload = {
    baseVersionId,
    src,
    alt,
    ...(after === undefined
      ? {}
      : { after: { quote: after.quote, spliceByteOffset: after.spliceByteOffset } }),
  };
  let res: Response;
  try {
    res = await request(embedImagePath(ws, docPath), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    return { ok: false, status: 0, message: "Can’t reach DraftMesh right now." };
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
    const envelope = looseEnvelope(body);
    if (envelope === null) return { ok: false, status: res.status, message: UNEXPECTED };
    return { ok: false, status: res.status, code: envelope.code, message: envelopeText(envelope) };
  }
  const versionId =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>)["versionId"] : undefined;
  if (typeof versionId !== "string" || versionId === "") {
    return { ok: false, status: res.status, message: UNEXPECTED };
  }
  return { ok: true, versionId };
}

/**
 * Re-derive a selection anchor against FRESH document content (issue #478 F1),
 * before the embed is sent with that content's version.
 *
 * The daemon places the image only where the quote starts EXACTLY at
 * `spliceByteOffset` — there is no nearest-copy fallback, so an offset taken
 * from an older read must be brought up to date here or the photo lands after
 * the wrong copy of a repeated passage (or is refused):
 *   - the quote occurs exactly ONCE → that index (unchanged if it didn't move);
 *   - it occurs more than once, or not at all → null. The content changed
 *     (that is what the 412 said), so another copy may have shifted onto the
 *     old offset and which copy was meant can no longer be told. On null the
 *     caller must NOT send (and says where the file is).
 * Only the 412 retry calls this: the first attempt sends the selection as-is,
 * with the version it was resolved against. Copies are counted by the
 * daemon's own rule (`embedAnchorStarts`): a copy inside a marker envelope — a
 * commented passage's quote is stored verbatim in its marker — is not a
 * candidate, so commenting on a passage never makes it look repeated.
 */
export function rebaseEmbedAnchor(anchor: AnchorHint, content: string): AnchorHint | null {
  const starts = embedAnchorStarts(content, anchor.quote);
  const only = starts.length === 1 ? starts[0] : undefined;
  if (only === undefined) return null;
  return only === anchor.spliceByteOffset ? anchor : { quote: anchor.quote, spliceByteOffset: only };
}
