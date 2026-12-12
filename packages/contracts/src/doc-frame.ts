// Doc-frame bridge — the postMessage contract between an HTML document
// rendered inside the sandboxed doc-frame iframe and the host app: selections,
// in-workspace navigation, and the JSON data bridge.
//
// The frame is served from its own route (GET /doc-frame/{token}) with its own
// `Content-Security-Policy: sandbox allow-scripts` because the SPA's CSP
// (`script-src 'self'`) is inherited by `srcdoc` frames and would kill the
// bridge script. The daemon appends a dependency-free bridge script to the raw
// document; that script posts exactly these messages to `window.parent`.
//
// Wire-shaped by intent: both ends (daemon-injected script, web app listener)
// must agree, so the shapes live here rather than in either surface.
//
// **The parent MUST NOT filter these messages on `event.origin`.** The frame is
// `sandbox="allow-scripts"` *without* `allow-same-origin`, so the document runs
// in an opaque origin and every message it posts arrives with
// `event.origin === "null"`. The usual `if (event.origin !== location.origin)
// return;` guard silently drops all of them — the frame renders and commenting
// just never responds. Discriminate on `event.source === iframeEl.contentWindow`
// instead. (That same opaque origin is why the bridge exists at all: the parent
// cannot reach into `contentDocument` to read the selection itself.)

/**
 * A live, non-collapsed selection inside the frame.
 *
 * `rect` is in **frame-viewport coordinates** (the frame's own scroll/viewport
 * origin, straight from `Range.getBoundingClientRect()`) — the host must offset
 * it by the iframe element's own position before drawing anything over it.
 *
 * `before`/`after` carry up to 64 characters of the *rendered* text adjacent to
 * the selection on either side. They exist for occurrence disambiguation: the
 * selected text alone is frequently ambiguous in a document that repeats a
 * phrase, and the surrounding context is what lets an anchor be re-resolved.
 */
export type DocFrameSelectionMessage = {
  dm: "selection";
  text: string;
  before: string;
  after: string;
  rect: { top: number; left: number; width: number; height: number };
};

/** The selection inside the frame collapsed or was emptied. */
export type DocFrameSelectionClearedMessage = { dm: "selection-cleared" };

/**
 * Frame → host: open another document of the SAME workspace in the app
 * (issue #408). `doc` is a workspace-relative path (`design/x/board.html`),
 * never a URL; `section` is an optional heading slug. The document view
 * scrolls to it once a MARKDOWN target renders; hosts without a heading
 * surface for the target (an HTML or JSON target, the landing page, the
 * phone reader) open the document at the top and ignore it.
 *
 * The sandbox stays exactly as it is — no `allow-top-navigation`, no
 * `allow-popups` — so this message is the ONLY way a rendered page can lead
 * anywhere: the bridge posts it for a plain relative `<a href>` click whose
 * target resolves inside the workspace, and page scripts can post it
 * themselves through `window.draftmesh.navigate(doc, section?)`. It is a
 * request, not a capability: the host validates the path at its trust
 * boundary (safe, listable, same workspace — `parseDocFrameEvent`) and opens
 * it exactly as a tree click would, which is something the viewer could
 * already do. Nothing is written.
 */
export type DocFrameNavigateMessage = { dm: "navigate"; doc: string; section?: string };

/** Every message the doc-frame bridge can post to its parent. */
export type DocFrameMessage =
  | DocFrameSelectionMessage
  | DocFrameSelectionClearedMessage
  | DocFrameNavigateMessage
  | DocFrameReadJsonRequest
  | DocFrameWriteJsonRequest;

// ---------------------------------------------------------------------------
// JSON data bridge (JSON doc support). HTML docs consume workspace .json data
// stores through the same postMessage bridge that carries selections: the
// frame's `window.draftmesh.readJson(path)` posts a read request, the HOST
// (which holds the authenticated daemon session — the opaque-origin frame
// holds nothing) reads the doc and posts the parsed value back, and the host
// pushes `json-changed` when a workspace JSON doc's bytes move so open
// dashboards can re-read. Host→frame messages exist here too because both
// ends must agree on them, exactly like the selection shapes above.
// ---------------------------------------------------------------------------

/** Frame → host: request the parsed content of a workspace JSON document. */
export type DocFrameReadJsonRequest = { dm: "read-json"; id: string; path: string };

/** Why a readJson request was refused. `unsupported_path` covers unsafe
 * relative paths and any non-.json target — the bridge reads DATA stores
 * only, never `.md`/`.html` document content. */
export type DocFrameReadJsonError = "not_found" | "invalid_json" | "unsupported_path";

/** Host → frame: the answer to a `read-json` request, correlated by `id`. */
export type DocFrameReadJsonResult =
  | { dm: "read-json-result"; id: string; ok: true; data: unknown }
  | { dm: "read-json-result"; id: string; ok: false; error: DocFrameReadJsonError };

// ---------------------------------------------------------------------------
// Writable JSON (issue #132). `window.draftmesh.writeJson(path, data)` posts a
// write REQUEST — and a request is all it can ever be: a bridge message proves
// the DOCUMENT asked, never that the user did (UNTRUSTED INPUT note in
// html-doc-frame.tsx). The host renders its own confirm UI — outside the
// frame, unspoofable — before issuing the authenticated, versioned save, and
// posts the outcome back correlated by `id`. Declining is a normal outcome
// ("denied"), not an exception path.
// ---------------------------------------------------------------------------

/** Frame → host: ask to persist `data` as a workspace JSON document. `data`
 * is the raw structured-cloneable value (parity with readJson's parsed
 * resolution); the HOST serializes it to the one normal form it writes. */
export type DocFrameWriteJsonRequest = {
  dm: "write-json";
  id: string;
  path: string;
  data: unknown;
};

/** Why a writeJson request did not persist.
 *  - `unsupported_path` — unsafe relative path or a non-.json target.
 *  - `not_found` — the bridge writes EXISTING data stores only; creation
 *    stays with the doc-create flow and MCP.
 *  - `invalid_data` — the value does not serialize to JSON.
 *  - `too_large` — serialized payload over the byte cap (host- or daemon-side).
 *  - `busy` — a write ask for this frame is already pending; retry after it
 *    settles.
 *  - `denied` — the user declined (or dismissed) the host confirm.
 *  - `conflict` — the target moved on since the preview was taken (staleness
 *    gate); re-read and re-ask.
 *  - `save_failed` — residual transport/server failure. */
export type DocFrameWriteJsonError =
  | "unsupported_path"
  | "not_found"
  | "invalid_data"
  | "too_large"
  | "busy"
  | "denied"
  | "conflict"
  | "save_failed";

/** Host → frame: the outcome of a `write-json` request, correlated by `id`. */
export type DocFrameWriteJsonResult =
  | { dm: "write-json-result"; id: string; ok: true }
  | { dm: "write-json-result"; id: string; ok: false; error: DocFrameWriteJsonError };

