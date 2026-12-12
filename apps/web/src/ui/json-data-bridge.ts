// Host half of the doc-frame JSON data bridge (JSON doc support).
//
// The sandboxed HTML frame (opaque origin, no credentials) asks for workspace
// JSON data by posting `read-json`, and asks to persist it by posting
// `write-json` (see contracts/doc-frame.ts and the UNTRUSTED INPUT note in
// html-doc-frame.tsx — a bridge message proves the DOCUMENT asked, never that
// the user did). A read of a workspace .json the viewer can already read is
// the one action that evidence authorizes on its own; a WRITE additionally
// requires the host's own confirm UI, which is why the write path is split
// into prepare (gate + assemble) and commit (PUT) around that user act. The
// host answers through its authenticated daemon session. Paths are bounded
// and gated here, at the trust boundary: safe relative paths with format
// "json" only — the bridge serves DATA stores, never .md/.html content.

import {
  docFormatForPath,
  isErrorEnvelope,
  isSafeRelativePath,
  isSafeStoredPath,
  type DocFrameReadJsonRequest,
  type DocFrameReadJsonResult,
  type DocFrameWriteJsonRequest,
  type DocFrameWriteJsonResult,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";

/** Longest correlation id accepted from the frame; longer is a fabricated message. */
const MAX_ID_LENGTH = 64;
/** Longest path accepted from the frame. */
const MAX_PATH_LENGTH = 512;

export function parseReadJsonRequest(
  event: Pick<MessageEvent, "data" | "source">,
  expectedSource: Window | null
): DocFrameReadJsonRequest | null {
  if (expectedSource === null) return null;
  if (event.source !== expectedSource) return null;
  const data: unknown = event.data;
  if (data === null || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (rec["dm"] !== "read-json") return null;
  const id = rec["id"];
  const path = rec["path"];
  if (typeof id !== "string" || id === "" || id.length > MAX_ID_LENGTH) return null;
  if (typeof path !== "string" || path === "" || path.length > MAX_PATH_LENGTH) return null;
  return { dm: "read-json", id, path };
}

export async function answerReadJson(
  request: DaemonRequest,
  ws: string,
  msg: DocFrameReadJsonRequest
): Promise<DocFrameReadJsonResult> {
  const fail = (
    error: "not_found" | "invalid_json" | "unsupported_path"
  ): DocFrameReadJsonResult => ({
    dm: "read-json-result",
    id: msg.id,
    ok: false,
    error,
  });
  // A read is a lookup (#1494); the write below keeps the strict rule.
  if (!isSafeStoredPath(msg.path) || docFormatForPath(msg.path) !== "json") {
    return fail("unsupported_path");
  }
  let res: Response;
  try {
    // encodeURIComponent is INSIDE the try: it throws URIError on a lone
    // surrogate, which isSafeRelativePath does not reject — an uncaught throw
    // here strands the frame's promise.
    const encodedWs = encodeURIComponent(ws);
    const encodedPath = msg.path.split("/").map(encodeURIComponent).join("/");
    // no-store: dashboards re-read immediately after a json-changed event, and
    // that read must reflect the write that fired the event (DaemonRequest's
    // cache note in connection-store.ts — live, rapidly-changing reads).
    res = await request(`/v1/workspaces/${encodedWs}/docs/${encodedPath}`, {
      method: "GET",
      cache: "no-store",
    });
  } catch {
    return fail("not_found");
  }
  if (!res.ok) return fail("not_found");
  let content: string;
  try {
    const body: unknown = await res.json();
    const c = (body as Record<string, unknown>)["content"];
    if (typeof c !== "string") return fail("not_found");
    content = c;
  } catch {
    return fail("not_found");
  }
  try {
    return { dm: "read-json-result", id: msg.id, ok: true, data: JSON.parse(content) };
  } catch {
    // Tolerated on read everywhere else; here the honest answer is an error
    // the dashboard can render, not a null it would mistake for data.
    return fail("invalid_json");
  }
}

// ---------------------------------------------------------------------------
// Writable JSON (issue #132). A `write-json` bridge message is a REQUEST — it
// proves the document asked, never that the user did — so the write is split
// in two around the host's own confirm UI: prepareWriteJson gates the ask and
// assembles everything the dialog needs (target path, serialized payload,
// current content, the version base), and commitWriteJson performs the
// authenticated, staleness-checked PUT only after the user approved. This
// module never decides to write; the component layer owns that gap.
// ---------------------------------------------------------------------------

/** Serialized-payload byte cap. Matches the daemon's default document cap
 * (`maxDocumentBytes`, apps/daemon/src/main.ts) so an oversized ask fails
 * honestly BEFORE a confirm dialog appears rather than 413ing after the user
 * approved. The JSON-escaped PUT body can still exceed the daemon's cap for a
 * payload just under this one — commitWriteJson maps that 413 to the same
 * `too_large`. */
export const MAX_WRITE_JSON_BYTES = 1024 * 1024;

/** Characters that must never appear in a path the confirm dialog will show:
 * C0/C1 controls, the Bidi_Control set (LRM/RLM/ALM, overrides, embeddings,
 * isolates), and the common invisible/zero-width format characters (ZWSP,
 * ZWNJ/ZWJ, word joiner, soft hyphen, BOM, line/para separators). The dialog
 * naming the target truthfully IS the authorization, so a path that could
 * render misleadingly is refused outright rather than sanitized for display —
 * the string shown and the string written must be the same. This is a display
 * defense, not an exhaustive confusables list (look-alike letters remain);
 * decision 4 (existing docs only) bounds what a residual look-alike can do. */
// eslint-disable-next-line no-control-regex
const DISPLAY_UNSAFE_PATH_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;

export function parseWriteJsonRequest(
  event: Pick<MessageEvent, "data" | "source">,
  expectedSource: Window | null
): DocFrameWriteJsonRequest | null {
  if (expectedSource === null) return null;
  if (event.source !== expectedSource) return null;
  const data: unknown = event.data;
  if (data === null || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (rec["dm"] !== "write-json") return null;
  const id = rec["id"];
  const path = rec["path"];
  if (typeof id !== "string" || id === "" || id.length > MAX_ID_LENGTH) return null;
  if (typeof path !== "string" || path === "" || path.length > MAX_PATH_LENGTH) return null;
  if (!("data" in rec)) return null;
  return { dm: "write-json", id, path, data: rec["data"] };
}

/**
 * A refusal for a `write-json` message that parseWriteJsonRequest rejected but
 * whose correlation id is itself valid — an over-long path, a non-string
 * path, a missing `data` key. Without this, such an ask is dropped silently
 * and the frame's promise strands in a live frame; with it, the host answers
 * `unsupported_path`/`invalid_data` as the spec's error vocabulary promises.
 * Returns null when the message isn't a sourced `write-json` at all, or when
 * even the id is unusable (nothing to correlate an answer to — a fabricated
 * message stays unanswered).
 */
export function writeJsonParseRefusal(
  event: Pick<MessageEvent, "data" | "source">,
  expectedSource: Window | null
): DocFrameWriteJsonResult | null {
  if (expectedSource === null) return null;
  if (event.source !== expectedSource) return null;
  const data: unknown = event.data;
  if (data === null || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (rec["dm"] !== "write-json") return null;
  const id = rec["id"];
  if (typeof id !== "string" || id === "" || id.length > MAX_ID_LENGTH) return null;
  const path = rec["path"];
  if (typeof path !== "string" || path === "" || path.length > MAX_PATH_LENGTH) {
    return writeJsonFailure(id, "unsupported_path");
  }
  if (!("data" in rec)) return writeJsonFailure(id, "invalid_data");
  // Shape-valid after all — the caller should have gotten a parse hit; treat
  // as not-ours rather than refusing a message parse would accept.
  return null;
}

/** Everything the confirm dialog and the commit need, assembled by prepare. */
export interface PreparedJsonWrite {
  path: string;
  /** The exact bytes commit will PUT — one normal form, diff-friendly. */
  newContent: string;
  /** What the target holds now (for the dialog's before/after framing). */
  currentContent: string;
  /** The version the read observed; the PUT's staleness base. */
  baseVersionId: string;
}

export function writeJsonFailure(
  id: string,
  error: (DocFrameWriteJsonResult & { ok: false })["error"]
): DocFrameWriteJsonResult {
  return { dm: "write-json-result", id, ok: false, error };
}

/**
 * Gate a write ask and assemble the confirm dialog's inputs. Returns either a
 * refusal result to post straight back, or the prepared write. Path gates
 * mirror the read side; serialization happens here (host-side, one normal
 * form) so the size cap and `invalid_data` fire before any UI appears; the
 * read (no-store — the base must be current) both proves the target exists
 * and pins the staleness base the eventual PUT carries.
 */
export async function prepareWriteJson(
  request: DaemonRequest,
  ws: string,
  msg: DocFrameWriteJsonRequest
): Promise<{ kind: "refused"; result: DocFrameWriteJsonResult } | { kind: "prepared"; prepared: PreparedJsonWrite }> {
  const refuse = (
    error: (DocFrameWriteJsonResult & { ok: false })["error"]
  ): { kind: "refused"; result: DocFrameWriteJsonResult } => ({
    kind: "refused",
    result: writeJsonFailure(msg.id, error),
  });
  if (
    !isSafeRelativePath(msg.path) ||
    docFormatForPath(msg.path) !== "json" ||
    DISPLAY_UNSAFE_PATH_CHARS.test(msg.path)
  ) {
    return refuse("unsupported_path");
  }
  let newContent: string;
  try {
    const serialized: unknown = JSON.stringify(msg.data, null, 2);
    // stringify returns undefined for undefined/functions/symbols and throws
    // on cycles/BigInt — both are the same honest answer here.
    if (typeof serialized !== "string") return refuse("invalid_data");
    newContent = `${serialized}\n`;
  } catch {
    return refuse("invalid_data");
  }
  if (new TextEncoder().encode(newContent).length > MAX_WRITE_JSON_BYTES) {
    return refuse("too_large");
  }
  let res: Response;
  try {
    // encodeURIComponent INSIDE the try, exactly as on the read side: a lone
    // surrogate passes isSafeRelativePath but throws URIError here, and an
    // uncaught throw would wedge the caller's busy latch for the frame's life.
    const encodedWs = encodeURIComponent(ws);
    const encodedPath = msg.path.split("/").map(encodeURIComponent).join("/");
    res = await request(`/v1/workspaces/${encodedWs}/docs/${encodedPath}`, {
      method: "GET",
      cache: "no-store",
    });
  } catch {
    return refuse("not_found");
  }
  if (!res.ok) {
    // An existing target bigger than the daemon's read cap answers 413 — that
    // is a real, present file, so "not_found" would be a lie the author can't
    // act on; "too_large" is the truthful refusal.
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (isErrorEnvelope(body) && body.code === "payload_too_large") {
      return refuse("too_large");
    }
    return refuse("not_found");
  }
  let currentContent: string;
  let baseVersionId: string;
  try {
    const body: unknown = await res.json();
    const rec = body as Record<string, unknown>;
    const content = rec["content"];
    const versionId = rec["versionId"];
    if (typeof content !== "string" || typeof versionId !== "string" || versionId === "") {
      return refuse("not_found");
    }
    currentContent = content;
    baseVersionId = versionId;
  } catch {
    return refuse("not_found");
  }
  return {
    kind: "prepared",
    prepared: { path: msg.path, newContent, currentContent, baseVersionId },
  };
}

/**
 * The PUT itself — call ONLY after the user approved the prepared write in
 * the host's own confirm UI. Staleness (412) maps to `conflict` (the document
 * re-reads and re-asks); the daemon's own byte cap (413) maps to `too_large`;
 * everything else residual is `save_failed`. Success posts bare `ok: true` —
 * the confirmed bytes reach the frame through the normal `json-changed`
 * fan-out like any other save.
 */
export async function commitWriteJson(
  request: DaemonRequest,
  ws: string,
  id: string,
  prepared: PreparedJsonWrite
): Promise<DocFrameWriteJsonResult> {
  let res: Response;
  try {
    // Inside the try for the same lone-surrogate reason as prepare's encode —
    // unreachable here (prepare already encoded this exact path), kept so the
    // two call sites can't drift apart.
    const encodedWs = encodeURIComponent(ws);
    const encodedPath = prepared.path.split("/").map(encodeURIComponent).join("/");
    res = await request(`/v1/workspaces/${encodedWs}/docs/${encodedPath}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: prepared.newContent,
        baseVersionId: prepared.baseVersionId,
      }),
    });
  } catch {
    return writeJsonFailure(id, "save_failed");
  }
  if (res.ok) return { dm: "write-json-result", id, ok: true };
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (isErrorEnvelope(body)) {
    if (body.code === "precondition_failed") return writeJsonFailure(id, "conflict");
    if (body.code === "payload_too_large") return writeJsonFailure(id, "too_large");
  }
  return writeJsonFailure(id, "save_failed");
}

// ---------------------------------------------------------------------------
// Change bus: connection-screens' central `workspace.file.changed` handler
// calls notifyJsonFileChanged for every event; document-view subscribes while
// an HTML doc-frame is mounted and forwards `json-changed` into the frame.
// Module-level (not React state) because the two ends live in different
// component trees.
// ---------------------------------------------------------------------------

type JsonChangedListener = (ws: string, path: string) => void;
const listeners = new Set<JsonChangedListener>();

export function notifyJsonFileChanged(ws: string, path: string): void {
  if (docFormatForPath(path) !== "json") return;
  for (const listener of [...listeners]) listener(ws, path);
}

export function subscribeJsonFileChanged(listener: JsonChangedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
