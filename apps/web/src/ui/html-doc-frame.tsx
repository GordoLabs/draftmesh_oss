// Sandboxed rendered view for HTML documents.
//
// An HTML doc is shown as itself — the real markup, with its own CSS and its
// own scripts running — inside `<iframe sandbox="allow-scripts">`. The frame is
// served by the daemon's tokenless `GET /doc-frame/{token}` route, which
// carries its own `Content-Security-Policy: sandbox allow-scripts;
// frame-ancestors 'self'`. That route is tokenless because the capability
// token IS the authorization, so:
//
//   • tokens are SINGLE-USE with a ~60s TTL — mint one per iframe mount and
//     never cache the URL. Every mount, doc switch, and Refresh press mints a
//     fresh one (React 18 StrictMode's mount→cleanup→mount is why a generation
//     counter, not a "mint once" ref, guards this);
//   • `allow-same-origin` is NEVER added. It would hand the document's scripts
//     the host page's origin — the daemon's token, its cookies, its DOM. The
//     opaque origin is the whole point, and it is also why selections inside
//     the frame arrive as postMessage (see `doc-frame.ts` in contracts) rather
//     than being read off `contentDocument`.
//
// UNTRUSTED INPUT — read this before using anything the bridge delivers. The
// framed document runs its own scripts, and those scripts can post any bridge
// message they like: a "selection" the user never made, with text and context
// of the document's choosing. `event.source` cannot help, because the frame IS
// the legitimate source. A bridge message is therefore evidence that the
// DOCUMENT said something, never that the USER intended something. It must
// never authorize an action on its own — every write stays behind an explicit
// host-side click (the comment composer's own Submit), its contents are
// rendered as React text nodes and sent as JSON bodies (no HTML, no DOM
// injection), and its fields are bounded below before any of that. The one
// message that IS acted on directly is `navigate` (issue #408): it opens
// another document of the SAME workspace, which is something the viewer could
// already do with a tree click — nothing is written, the daemon still gates
// the read, and the path is validated below (safe, listable) before the host
// ever sees it. The workspace is never taken from the message: the host binds
// the path to the frame's own workspace.
//
// Snapshot semantics: the frame is NOT reloaded when the document's bytes
// change underneath it. Marker writes (comments) splice invisible HTML
// comments into the source — the rendered output is identical, and a reload
// would blow away whatever state the document's own scripts hold (an open
// accordion, a chart, a scroll position). When a change DOES alter the
// rendered output, the parent detects it (see `htmlRenderEquivalent`) and this
// component shows a "may be stale" hint offering an explicit Refresh instead.

import { useCallback, useEffect, useRef, useState, type JSX, type MutableRefObject } from "react";
import {
  isErrorEnvelope,
  isListableDocPath,
  isSafeStoredPath,
  type DocFrameMessage,
  type DocFrameNavigateMessage,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";

/**
 * Strip DraftMesh marker comments so two revisions of an HTML document can be
 * compared for *rendered* equivalence.
 *
 * Only marker comments are removed — an author's own `<!-- … -->` is a real
 * source change and a global comment strip would also chew through a
 * `<script>var s = "<!--";</script>`. The sentinel mirrors
 * `packages/contracts/src/markers/serialize.ts` (`<!-- @draftmesh{…} -->`).
 */
export function htmlRenderEquivalent(content: string): string {
  return content.replace(/<!--\s*@draftmesh\{[\s\S]*?-->/g, "");
}

/** Longest workspace path accepted in a `navigate` message; longer is rejected. */
const MAX_NAVIGATE_PATH = 512;
/** Longest section slug accepted in a `navigate` message; longer is rejected. */
const MAX_NAVIGATE_SECTION = 256;
/** Longest selection text accepted from the frame; longer is truncated. */
const MAX_SELECTION_TEXT = 10_000;
/** Longest `before`/`after` context accepted; longer is rejected outright. */
const MAX_SELECTION_CONTEXT = 256;

/**
 * Validate and parse a `message` event as a doc-frame bridge message.
 *
 * **Never filters on `event.origin`.** The frame is sandboxed without
 * `allow-same-origin`, so every message it posts arrives with
 * `origin === "null"`; the usual same-origin guard silently drops all of them.
 * `expectedSource` — the iframe's own `contentWindow` — is the discriminator.
 *
 * Exported (and taking `expectedSource` as a parameter rather than reading a
 * ref) so both the accept and the reject path are unit-testable without
 * fighting jsdom over `contentWindow` identity.
 *
 * Field sizes are bounded here, at the trust boundary (see the UNTRUSTED INPUT
 * note at the top of this module), and the two bounds behave differently on
 * purpose:
 *
 *   • `text` is TRUNCATED at {@link MAX_SELECTION_TEXT}. A user really can
 *     select an entire long document, and dropping that message would silently
 *     eat a legitimate comment; a truncated quote still anchors.
 *   • `before`/`after` are REJECTED past {@link MAX_SELECTION_CONTEXT}. The
 *     bridge sends at most 64 characters of each (see `doc-frame.ts`), so four
 *     times that is not a big selection — it is a fabricated message. Rejecting
 *     also sidesteps a truncation trap: the anchor scorer reads the *suffix* of
 *     `before` and the *prefix* of `after`, so a naive head-truncation of
 *     `before` would throw away the only part that is ever used.
 */
export function parseDocFrameEvent(
  event: Pick<MessageEvent, "data" | "source">,
  expectedSource: Window | null
): DocFrameMessage | null {
  if (expectedSource === null) return null;
  if (event.source !== expectedSource) return null;
  const data: unknown = event.data;
  if (data === null || typeof data !== "object") return null;
  const rec = data as Record<string, unknown>;
  if (rec["dm"] === "selection-cleared") return { dm: "selection-cleared" };
  if (rec["dm"] === "navigate") return parseNavigate(rec);
  if (rec["dm"] !== "selection") return null;
  if (
    typeof rec["text"] !== "string" ||
    typeof rec["before"] !== "string" ||
    typeof rec["after"] !== "string"
  ) {
    return null;
  }
  if (
    (rec["before"] as string).length > MAX_SELECTION_CONTEXT ||
    (rec["after"] as string).length > MAX_SELECTION_CONTEXT
  ) {
    return null;
  }
  const rect = rec["rect"];
  if (rect === null || typeof rect !== "object") return null;
  const r = rect as Record<string, unknown>;
  for (const key of ["top", "left", "width", "height"]) {
    if (typeof r[key] !== "number" || !Number.isFinite(r[key] as number)) return null;
  }
  return {
    dm: "selection",
    text: rec["text"].slice(0, MAX_SELECTION_TEXT),
    before: rec["before"],
    after: rec["after"],
    rect: {
      top: r["top"] as number,
      left: r["left"] as number,
      width: r["width"] as number,
      height: r["height"] as number,
    },
  };
}

/**
 * The `navigate` trust boundary (issue #408). `doc` must be a safe,
 * workspace-relative path (`isSafeStoredPath`: no `..`, no leading
 * separator, no drive letter, no NUL) naming a document the app lists
 * (`isListableDocPath`) — anything else, including an absolute URL, is
 * dropped whole. There is no workspace field to validate: the host opens the
 * path in the frame's OWN workspace, so a page cannot name another one. A
 * malformed `section` (non-string, or longer than any heading slug) drops the
 * message rather than just the section — the bridge only ever forwards a
 * link's own `#fragment`, so that shape is a fabricated message, not a slug.
 */
function parseNavigate(rec: Record<string, unknown>): DocFrameNavigateMessage | null {
  const doc = rec["doc"];
  if (typeof doc !== "string" || doc === "" || doc.length > MAX_NAVIGATE_PATH) return null;
  // Navigating opens a stored document: the lookup predicate (#1494).
  if (!isSafeStoredPath(doc) || !isListableDocPath(doc)) return null;
  const section = rec["section"];
  if (section === undefined || section === null || section === "") return { dm: "navigate", doc };
  if (typeof section !== "string" || section.length > MAX_NAVIGATE_SECTION) return null;
  return { dm: "navigate", doc, section };
}

type FrameState =
  | { status: "minting" }
  | { status: "ready"; url: string }
  | { status: "error"; message: string };

/** Parse the `{token, url}` mint response; null when the body is unusable. */
function parseMintBody(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object") return null;
  const url = (raw as Record<string, unknown>)["url"];
  // Root-relative by construction (`/doc-frame/{token}`). Anything else — an
  // absolute URL from a rogue or mismatched daemon — is refused rather than
  // loaded into a frame.
  if (typeof url !== "string" || !url.startsWith("/doc-frame/")) return null;
  return url;
}

export function HtmlDocFrame(props: {
  ws: string;
  path: string;
  request: DaemonRequest;
  /** The iframe element, exposed so the parent can validate `event.source`. */
  frameRef: MutableRefObject<HTMLIFrameElement | null>;
  /** True when the document's rendered bytes moved on since this frame loaded. */
  stale: boolean;
  /**
   * Fired on EVERY re-mint after the initial one — Refresh/Retry, and equally
   * any mint-effect dep moving under a mounted frame — so the parent can reset
   * its per-frame bookkeeping (staleness baseline, live selection); a re-mint
   * it never hears about leaves that bookkeeping pointed at a dead frame. The
   * mint effect below is the single call site. Today both hosts happen to make
   * the non-click triggers unreachable (`request` is minted per connect and a
   * reconnect remounts the whole connected subtree; doc identity is a `key`),
   * but that is a call-site detail — this contract is what keeps it from
   * becoming a correctness dependency.
   */
  onRefresh: () => void;
  /**
   * Issue #257 (D3): the page-kind landing gives the entry page the WHOLE
   * document region instead of the fixed box the document card draws it in.
   * Absent keeps the ordinary document view's geometry byte for byte — this
   * is an added variant, never a change to the default.
   */
  fullBleed?: boolean;
}): JSX.Element {
  const { ws, path, request, frameRef, stale, onRefresh } = props;
  const fullBleed = props.fullBleed === true;
  const [state, setState] = useState<FrameState>({ status: "minting" });
  // Bumped by Refresh/Retry. Also the effect's re-run trigger — a NEW token
  // means a new URL, which is what actually reloads the frame (an iframe whose
  // `src` is re-assigned the same string does not re-fetch, and the opaque
  // origin makes `contentWindow.location.reload()` unreachable).
  const [nonce, setNonce] = useState(0);
  const generationRef = useRef(0);
  // The parent rebuilds `onRefresh` whenever its document state moves (its
  // closure reads the current content), so listing it as a mint-effect dep
  // would re-mint — and reload — the frame on every marker write, exactly what
  // the snapshot semantics above forbid. The ref keeps the latest closure
  // callable without making its identity a re-mint trigger.
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    // Every run owns a generation; a response from an older one is dropped
    // rather than allowed to publish a burnt (single-use) token's URL. This is
    // what makes StrictMode's mount→cleanup→mount safe: the second mount mints
    // its own token and the first one's result is discarded.
    generationRef.current += 1;
    const generation = generationRef.current;
    let cancelled = false;
    // Any run after the first is a re-mint — regardless of which dep moved.
    // Refresh/Retry used to notify from their click handler, which silently
    // skipped every other trigger: a `ws`/`path`/`request` change would reload
    // the frame while the parent's staleness baseline and selection still
    // described the dead one. Today's call sites make those paths unreachable
    // (doc identity is a `key`; a reconnect remounts the subtree that owns
    // `request`), so notifying here is what keeps that an incidental fact
    // rather than a load-bearing one. (StrictMode's mount→cleanup→mount fires
    // this once on the second mount; the parent's reset is idempotent, so
    // that's harmless.)
    if (generation > 1) onRefreshRef.current();
    setState({ status: "minting" });

    void (async () => {
      let res: Response;
      try {
        res = await request(`/v1/workspaces/${encodeURIComponent(ws)}/doc-frame-token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path }),
        });
      } catch {
        if (!cancelled && generationRef.current === generation) {
          setState({ status: "error", message: "Couldn't load the rendered view." });
        }
        return;
      }
      if (cancelled || generationRef.current !== generation) return;

      if (!res.ok) {
        let message = "Couldn't load the rendered view.";
        try {
          const body: unknown = await res.json();
          if (isErrorEnvelope(body) && body.message !== "") message = body.message;
        } catch {
          // Non-JSON error body — the generic message stands.
        }
        if (!cancelled && generationRef.current === generation) {
          setState({ status: "error", message });
        }
        return;
      }

      let url: string | null = null;
      try {
        url = parseMintBody(await res.json());
      } catch {
        url = null;
      }
      if (cancelled || generationRef.current !== generation) return;
      setState(
        url === null
          ? { status: "error", message: "Couldn't load the rendered view." }
          : { status: "ready", url }
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [ws, path, request, nonce]);

  // No direct onRefresh() call here — the mint effect notifies on every
  // re-mint, and a second call from the handler would just double it up.
  const refresh = useCallback(() => {
    setNonce((n) => n + 1);
  }, []);

  return (
    <div
      data-dm-html-doc-frame
      className={fullBleed ? "flex min-h-0 flex-1 flex-col gap-2" : "flex flex-col gap-2"}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-500" role={stale ? "status" : undefined}>
          {stale ? "Rendered view may be stale — Refresh to see the latest." : null}
        </p>
        <button
          type="button"
          onClick={refresh}
          className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50"
        >
          Refresh
        </button>
      </div>
      {state.status === "error" ? (
        <div
          role="alert"
          className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-6 py-16 text-center"
        >
          <p className="text-sm text-zinc-700">{state.message}</p>
          <button
            type="button"
            onClick={refresh}
            className="rounded border border-zinc-300 px-3 py-1 text-sm text-zinc-700 hover:bg-white"
          >
            Retry
          </button>
        </div>
      ) : (
        <iframe
          ref={frameRef}
          // NEVER add allow-same-origin — see the file header.
          sandbox="allow-scripts"
          src={state.status === "ready" ? state.url : undefined}
          title={`Rendered view of ${path}`}
          className={
            fullBleed
              ? "min-h-0 w-full flex-1 rounded-lg border border-zinc-200 bg-white"
              : "h-[70vh] w-full rounded-lg border border-zinc-200 bg-white"
          }
        />
      )}
    </div>
  );
}
