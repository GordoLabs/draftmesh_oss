import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { docFormatForPath } from "@draftmesh/contracts";
import type { DaemonRequest } from "../../connection/connection-store";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { SaveTrigger } from "../../workspaces/doc-save-store";
import { htmlSelectionToAnchor } from "../../workspaces/html-selection-anchor";
import type { AnchorHint } from "../../workspaces/selection-anchor";
import type { DocMode } from "../doc-mode-memory";
import { htmlRenderEquivalent, parseDocFrameEvent } from "../html-doc-frame";
import {
  answerReadJson,
  commitWriteJson,
  parseReadJsonRequest,
  parseWriteJsonRequest,
  prepareWriteJson,
  subscribeJsonFileChanged,
  writeJsonFailure,
  writeJsonParseRefusal,
  type PreparedJsonWrite,
} from "../json-data-bridge";
import { READ_MENU_OFFSET_PX } from "./helpers";

/**
 * The HTML frame and JSON write bridge of `DocumentView`, moved verbatim
 * (#1407 Phase 3). Called at the position the group held in the component, so
 * its effects keep their place in the effect order.
 */
export function useHtmlFrameBridge({
  isHtmlDoc,
  mode,
  previewContent,
  showingLatestOverlay,
  showingCombineView,
  isJsonDoc,
  isGrefDoc,
  state,
  setReadSelPos,
  props,
  saveCurrent,
  setPendingFragment,
  docWs,
  request,
  liveDocRef,
  proseContainerRef,
}: {
  isHtmlDoc: boolean;
  mode: DocMode;
  previewContent: string | null;
  showingLatestOverlay: boolean;
  showingCombineView: boolean;
  isJsonDoc: boolean;
  isGrefDoc: boolean;
  state: DocReadState;
  setReadSelPos: Dispatch<SetStateAction<{ top: number; left: number } | null>>;
  props: { onNavigateDoc?: (ws: string, path: string) => void };
  saveCurrent: (trigger: SaveTrigger) => void;
  setPendingFragment: Dispatch<SetStateAction<{ ws: string; path: string; fragment: string } | null>>;
  docWs: string | null;
  request: DaemonRequest;
  liveDocRef: { current: string };
  proseContainerRef: { current: HTMLDivElement | null };
}) {
  // -------------------------------------------------------------------------
  // HTML docs: the sandboxed rendered frame + its selection bridge
  // -------------------------------------------------------------------------

  // The frame is mounted only for a live HTML doc in Viewing. Version previews
  // and the stale "View latest" overlay keep the v1 fallback (their read-only
  // stand-ins render the SOURCE, never a frame) — and because this drives the
  // mount, entering or leaving a preview naturally re-mints a fresh token.
  //
  // Deliberately NOT `canModify`, even though the two are equal today: this
  // gates whether the document is DISPLAYED, and `canModify` gates whether it
  // can be ANNOTATED. `canModify`'s own doc comment promises a future
  // doc-level read-only flag will AND into it — at which point reusing it here
  // would stop a read-only HTML doc from rendering at all instead of merely
  // refusing comments on it. The annotation gate stays on the menu, where the
  // markdown branch keeps it too.
  // storage#281: `!showingCombineView` folded in exactly as for the overlay above.
  const htmlFrameActive =
    isHtmlDoc && mode === "view" && previewContent === null && !showingLatestOverlay && !showingCombineView;
  // The JSON pretty view, gated exactly like the HTML frame above: a live doc
  // in Viewing only. Version previews and the stale "View latest" overlay keep
  // the raw-source fallback — those overlays render historical bytes through
  // their own read-only stand-ins, and a collapsible tree over them would
  // duplicate that surface for no gain. Invalid JSON needs no special case
  // here: JsonTreeView degrades to a notice + the raw file itself, and this
  // call site passes it the Code-view-aware recovery hint (the component's
  // default names only an external editor, so that it stays true on surfaces
  // with no mode switch).
  // storage#281: `!showingCombineView` folded in exactly as for the overlay above.
  // A Google reference file (`.gdoc`, `.gsheet`, `.gslides`) is a small JSON
  // pointer: with no Google connector on the hosted service (#1407), Viewing
  // shows it in the same read-only JSON tree as any other JSON document.
  const jsonViewActive =
    (isJsonDoc || isGrefDoc) && mode === "view" && previewContent === null && !showingLatestOverlay && !showingCombineView;
  const htmlFrameRef = useRef<HTMLIFrameElement | null>(null);
  // The document bytes the currently-loaded frame was rendered from, so the
  // stale check below compares against what is actually on screen rather than
  // against the previous render's props.
  const htmlFramedContentRef = useRef<string | null>(null);
  const [htmlFrameStale, setHtmlFrameStale] = useState(false);
  // The mapped anchor for the frame's live selection (null when there is none,
  // or the selection was cleared). `fallback` marks an anchor that will orphan.
  const [htmlFrameSelection, setHtmlFrameSelection] = useState<{
    anchor: AnchorHint;
    fallback: boolean;
  } | null>(null);
  // A doc-frame `writeJson` ask awaiting the user's decision (issue #132) —
  // non-null renders the confirm dialog. The ref is the synchronous busy
  // latch: it is set the moment an ask is admitted (state alone can't gate two
  // messages arriving in one tick) and holds until the ask fully settles —
  // through the async prepare, the open dialog, AND the commit PUT — so a
  // frame can never stack asks. The epoch ref invalidates in-flight
  // prepare/commit continuations when the frame's life ends (doc switch,
  // Viewing→Code): a dead frame's ask must neither surface a dialog nor post
  // into the replacement frame.
  const [pendingJsonWrite, setPendingJsonWrite] = useState<{
    id: string;
    /** The frame-life epoch this ask belongs to; confirm refuses a mismatch. */
    epoch: number;
    prepared: PreparedJsonWrite;
  } | null>(null);
  const jsonWriteBusyRef = useRef(false);
  const jsonWriteEpochRef = useRef(0);

  const htmlDocKey = state.status === "loaded" ? `${state.ws}\x00${state.path}` : null;
  // Anything that ends the current frame's life resets every piece of
  // per-frame bookkeeping: a doc switch (the component is keyed on this same
  // key) and — just as importantly — the frame being unmounted at all. A
  // Viewing→Code→Viewing round trip mints a brand-new token, and keeping the
  // pre-round-trip baseline would diff that freshly-loaded frame against stale
  // bytes and declare it out of date the moment it appeared.
  //
  // Declared BEFORE the staleness comparison below so, on the render where
  // both run, the reset lands first and the comparison then adopts the current
  // bytes as its baseline instead of diffing against the previous frame's.
  useEffect(() => {
    htmlFramedContentRef.current = null;
    setHtmlFrameStale(false);
    setHtmlFrameSelection(null);
    // The frame that asked is gone (or being replaced) — drop any pending
    // writeJson ask with it. No result is posted: there is no frame left to
    // hear it, and the id means nothing to a successor frame.
    setPendingJsonWrite(null);
    jsonWriteBusyRef.current = false;
    jsonWriteEpochRef.current += 1;
  }, [htmlDocKey, htmlFrameActive]);

  // Staleness, deliberately NOT "the version changed": a marker write splices
  // an invisible HTML comment into the source, so the rendered output is
  // byte-identical and reloading would only destroy the document's own script
  // state (see html-doc-frame.tsx's snapshot-semantics note). Comparing the
  // marker-stripped bytes answers the question that actually matters — did
  // anything a reader can SEE change? — regardless of which path (external
  // write, pull, our own comment) delivered the new content.
  useEffect(() => {
    if (!htmlFrameActive || state.status !== "loaded") return;
    const framed = htmlFramedContentRef.current;
    if (framed === null) {
      htmlFramedContentRef.current = state.content;
      return;
    }
    if (htmlRenderEquivalent(framed) !== htmlRenderEquivalent(state.content)) {
      setHtmlFrameStale(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [htmlFrameActive, state.status, state.status === "loaded" ? state.content : null]);

  // Refresh (explicit user action): re-baseline against what the newly-minted
  // frame will render. The component itself owns actually re-minting.
  const handleHtmlFrameRefresh = useCallback(() => {
    htmlFramedContentRef.current = state.status === "loaded" ? state.content : null;
    setHtmlFrameStale(false);
    setHtmlFrameSelection(null);
    setReadSelPos(null);
    // Refresh re-mints the frame into the SAME iframe element (an internal
    // nonce in HtmlDocFrame — htmlDocKey doesn't change), so the reset effect
    // below never sees it. A writeJson ask from the pre-Refresh document must
    // not outlive it: bump the epoch so in-flight prepare/commit continuations
    // go quiet, and drop any open confirm. Invariant: every epoch bump MUST
    // also release the busy latch, or a swallowed continuation would hold it
    // forever.
    setPendingJsonWrite(null);
    jsonWriteBusyRef.current = false;
    jsonWriteEpochRef.current += 1;
  }, [state]);

  // Issue #408: a validated `navigate` bridge message opens another document
  // of THIS workspace through the same door as an internal markdown link
  // (followLink below) — unsaved edits flushed first, the fragment
  // scrolled to once the target renders. A ref, not an effect dep: the
  // closure reads `saveCurrent` and `props.onNavigateDoc`, both of which are
  // rebuilt as document state moves, and listing them would re-subscribe the
  // bridge listener on every marker write.
  const navigateFromFrameRef = useRef<(navWs: string, navPath: string, section?: string) => void>(
    () => {}
  );
  navigateFromFrameRef.current = (navWs, navPath, section) => {
    if (props.onNavigateDoc == null) return;
    saveCurrent("navigate");
    props.onNavigateDoc(navWs, navPath);
    // The bridge forwards a link's raw #fragment as the section for every
    // target, but pendingFragment is resolved against MARKDOWN headings
    // (resolveSectionAnchor); on an .html or .json target it can only come
    // back unresolved and paint the "section no longer exists" notice over a
    // page that has the anchor. The frame never receives the fragment
    // either, so for those formats the honest behaviour is to open at the
    // top — drop the section rather than assert something false.
    const fragment = section != null && docFormatForPath(navPath) === "markdown" ? section : null;
    setPendingFragment(fragment !== null ? { ws: navWs, path: navPath, fragment } : null);
  };

  // The selection bridge. `event.origin` is ALWAYS "null" here (opaque origin
  // — see contracts/doc-frame.ts); `event.source` identity is the only valid
  // discriminator, and `parseDocFrameEvent` takes it as a parameter so both
  // the accept and the reject path are unit-testable.
  useEffect(() => {
    if (!htmlFrameActive) return;
    function onMessage(event: MessageEvent): void {
      const msg = parseDocFrameEvent(event, htmlFrameRef.current?.contentWindow ?? null);
      if (msg === null) {
        // Not a selection message — try the JSON data bridge. Both parsers
        // take the frame's own contentWindow as the discriminator (the frame
        // is sandboxed, so `event.origin` is always "null"), and both refuse
        // anything from any other window.
        const readReq = parseReadJsonRequest(event, htmlFrameRef.current?.contentWindow ?? null);
        if (readReq !== null && docWs !== null) {
          void answerReadJson(request, docWs, readReq).then((result) => {
            // "*" is correct and required: the sandboxed frame has an opaque
            // origin, so no concrete targetOrigin could ever match it. The
            // answer carries only data the frame explicitly asked for, and
            // only from a workspace .json the viewer can already read.
            htmlFrameRef.current?.contentWindow?.postMessage(result, "*");
          });
          return;
        }
        // writeJson ask (issue #132). Parsing proves only that the DOCUMENT
        // asked; nothing is written here. prepare gates the ask and reads the
        // target for the preview/base, and its success renders the confirm
        // dialog — the user's choice there is what commits or denies.
        const writeReq = parseWriteJsonRequest(event, htmlFrameRef.current?.contentWindow ?? null);
        if (writeReq !== null && docWs !== null) {
          if (jsonWriteBusyRef.current) {
            htmlFrameRef.current?.contentWindow?.postMessage(
              writeJsonFailure(writeReq.id, "busy"),
              "*"
            );
            return;
          }
          jsonWriteBusyRef.current = true;
          const epoch = jsonWriteEpochRef.current;
          void prepareWriteJson(request, docWs, writeReq).then(
            (outcome) => {
              // Frame life ended while preparing — the reset effect already
              // cleared the latch for its successor; stay silent.
              if (jsonWriteEpochRef.current !== epoch) return;
              if (outcome.kind === "refused") {
                jsonWriteBusyRef.current = false;
                htmlFrameRef.current?.contentWindow?.postMessage(outcome.result, "*");
                return;
              }
              setPendingJsonWrite({ id: writeReq.id, epoch, prepared: outcome.prepared });
            },
            () => {
              // prepare is written to never reject; this net is what keeps ANY
              // future rejection from wedging the busy latch for the frame's
              // whole life (every later ask would answer "busy" forever).
              if (jsonWriteEpochRef.current !== epoch) return;
              jsonWriteBusyRef.current = false;
              htmlFrameRef.current?.contentWindow?.postMessage(
                writeJsonFailure(writeReq.id, "save_failed"),
                "*"
              );
            }
          );
          return;
        }
        // A write-json-shaped message parse refused (over-long path, missing
        // data) still deserves its promised error — a silent drop strands the
        // frame's promise while the frame is alive and healthy.
        const writeRefusal = writeJsonParseRefusal(
          event,
          htmlFrameRef.current?.contentWindow ?? null
        );
        if (writeRefusal !== null) {
          htmlFrameRef.current?.contentWindow?.postMessage(writeRefusal, "*");
        }
        return;
      }
      if (msg.dm === "selection-cleared") {
        setHtmlFrameSelection(null);
        setReadSelPos(null);
        return;
      }
      if (msg.dm === "navigate") {
        // The parser proved the path safe and listable; binding it to `docWs`
        // — the frame's own workspace, never one the message could name — is
        // what keeps a page from reaching across workspaces.
        if (docWs !== null) navigateFromFrameRef.current(docWs, msg.doc, msg.section);
        return;
      }
      // Anything that is not a selection message (e.g. the JSON data-bridge
      // request) is not this listener's business.
      if (msg.dm !== "selection") return;
      // Map against the CURRENT buffer, not the bytes the frame was rendered
      // from: the daemon splices into what it holds now, and marker adoption
      // may already have shifted offsets since the frame loaded.
      const mapping = htmlSelectionToAnchor(liveDocRef.current, msg);
      if (mapping === null) {
        setHtmlFrameSelection(null);
        setReadSelPos(null);
        return;
      }
      setHtmlFrameSelection({ anchor: mapping.anchor, fallback: mapping.fallback });

      // `msg.rect` is in FRAME-viewport coordinates; the menu wants prose-
      // container coordinates. Offsetting by the iframe element's own position
      // converts between them — and because the rect is already relative to
      // the frame's viewport, the frame's internal scroll needs no correction.
      const container = proseContainerRef.current;
      const frame = htmlFrameRef.current;
      let top = 0;
      let left = 0;
      if (container !== null && frame !== null) {
        try {
          const frameRect = frame.getBoundingClientRect();
          const containerRect = container.getBoundingClientRect();
          top = frameRect.top - containerRect.top + msg.rect.top - READ_MENU_OFFSET_PX;
          left = Math.max(0, frameRect.left - containerRect.left + msg.rect.left);
        } catch {
          // No layout engine (jsdom) — keep the origin fallback, exactly as
          // the markdown selectionchange path does. Visibility semantics never
          // depend on layout resolvability.
        }
      }
      setReadSelPos({ top, left });
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [htmlFrameActive, docWs, request]);

  // Push `json-changed` into the frame so open dashboards re-read (spec:
  // read-on-demand + a change event, never polling). connection-screens'
  // central `workspace.file.changed` handler feeds the module-level bus; this
  // end is subscribed only while an HTML doc's frame is actually mounted, and
  // only forwards events for the frame's own workspace.
  useEffect(() => {
    if (!htmlFrameActive) return;
    return subscribeJsonFileChanged((eventWs, path) => {
      if (eventWs !== docWs) return;
      htmlFrameRef.current?.contentWindow?.postMessage({ dm: "json-changed", path }, "*");
    });
  }, [htmlFrameActive, docWs]);

  // The user approved the pending writeJson ask — the one path that writes.
  // The dialog closes immediately but the busy latch holds until the PUT
  // settles, so the frame cannot stack a second ask onto an in-flight commit.
  const handleJsonWriteConfirm = useCallback(() => {
    if (pendingJsonWrite === null || docWs === null) return;
    const { id, epoch, prepared } = pendingJsonWrite;
    setPendingJsonWrite(null);
    // A click landing after the asking frame's life ended (any epoch bump)
    // must not write on a dead frame's behalf. Whoever bumped the epoch
    // already released the latch.
    if (epoch !== jsonWriteEpochRef.current) return;
    void commitWriteJson(request, docWs, id, prepared).then(
      (result) => {
        if (jsonWriteEpochRef.current !== epoch) return;
        jsonWriteBusyRef.current = false;
        htmlFrameRef.current?.contentWindow?.postMessage(result, "*");
      },
      () => {
        // commit never rejects by contract; the net exists so no future
        // rejection can wedge the busy latch (see the prepare chain's twin).
        if (jsonWriteEpochRef.current !== epoch) return;
        jsonWriteBusyRef.current = false;
        htmlFrameRef.current?.contentWindow?.postMessage(
          writeJsonFailure(id, "save_failed"),
          "*"
        );
      }
    );
  }, [pendingJsonWrite, docWs, request]);

  // Every non-approval way out of the dialog (Don't save, Esc, click-outside):
  // nothing is written, the document's promise rejects with "denied".
  const handleJsonWriteDecline = useCallback(() => {
    if (pendingJsonWrite === null) return;
    const { id, epoch } = pendingJsonWrite;
    setPendingJsonWrite(null);
    // Mirrors confirm's stale-epoch refusal: a duplicate decline landing in
    // the same task as an epoch bump must not release a SUCCESSOR ask's latch
    // (whoever bumped already released this one).
    if (epoch !== jsonWriteEpochRef.current) return;
    jsonWriteBusyRef.current = false;
    htmlFrameRef.current?.contentWindow?.postMessage(writeJsonFailure(id, "denied"), "*");
  }, [pendingJsonWrite]);

  return {
    htmlFrameActive,
    jsonViewActive,
    htmlFrameRef,
    htmlFrameStale,
    htmlFrameSelection,
    pendingJsonWrite,
    htmlDocKey,
    handleHtmlFrameRefresh,
    handleJsonWriteConfirm,
    handleJsonWriteDecline,
  };
}
