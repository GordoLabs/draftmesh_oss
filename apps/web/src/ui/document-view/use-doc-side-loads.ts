import { useEffect, useRef } from "react";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { DocHistoryStore } from "../../workspaces/doc-history-store";
import { useDocHistory } from "../../workspaces/use-doc-history";
import { MAX_AUTO_HISTORY_PAGES } from "./helpers";

/**
 * The side loads of `DocumentView` (the sign-off auto-history), moved verbatim
 * (#1407 Phase 3). Called at the position the group held in the component, so
 * its effects keep their order.
 */
export function useDocSideLoads({
  state,
  docHistoryStore,
}: {
  state: DocReadState;
  docHistoryStore: DocHistoryStore;
}) {
  // WEB-005/WEB-021: whether the version-history panel is expanded. Mirrors
  // the WEB-008/009 comments disclosure — always mounted as a collapsible
  // right-side panel, collapsed by default on every doc open (see the
  // isDifferentDoc reset below).

  // Issue #45 T1: the approval badge's version number is derived from the
  // SAME per-document history the panel pages through (never from the opaque
  // versionId), so the badge and the history list can never disagree. When
  // the history isn't loaded (panel never opened) or isn't complete, the
  // badge simply omits the number.
  const historyState = useDocHistory(docHistoryStore);

  // Issue #206: "don't make me open a panel to learn what I signed."
  //
  // The ordinal is only knowable from the FULL per-document history (the list
  // is newest-first; counting from the oldest needs all of it), and until now
  // that history arrived only when the reader opened the Version history
  // panel — so a record that HAS a version showed a date and nothing else.
  // When this document carries a sign-off record or an open ask that pins a
  // version, fetch the history for it without being asked.
  //
  // Deliberately NOT unconditional: a document with no sign-off marker gains
  // nothing from the fetch, so an ordinary read still costs one request.
  //
  // The loaded document's own ws/path — the render's `ws`/`path` are bound
  // further down, inside the `case "loaded"` branch, so this hook reads them
  // off the state the same way `markerOpDoc` above does.
  const signoffDocWs = state.status === "loaded" ? state.ws : null;
  const signoffDocPath = state.status === "loaded" ? state.path : null;
  // The read's versionId is part of the auto-load KEY (epic #406): every
  // marker write captures a new version, and a history cached before that
  // capture is one behind — `currentVersionOrdinal`'s fallback would then
  // name the previous version as the one on screen. Re-arming the load when
  // the version advances keeps the list at least as new as the read, which is
  // the one condition that makes the fallback honest.
  const signoffDocVersion = state.status === "loaded" ? state.versionId : null;
  const signoffNeedsHistory =
    state.status === "loaded" &&
    state.markers.some((m) => {
      // Every approval is a record worth numbering, stale or not; a request
      // only while it is still asking (a resolved one is not rendered).
      const numbered =
        m.type === "approval" || (m.type === "approval_request" && m.status === "open");
      if (!numbered) return false;
      const pinned = (m.payload as { versionId?: unknown }).versionId;
      return typeof pinned === "string" && pinned !== "";
    });

  // Auto-paging bookkeeping for the effect below, per document.
  //   `pages`      — loadMore() calls this component has issued for this doc.
  //   `opened`     — whether it has already asked the store to open this doc,
  //                  so a "failed" first page is never retried in a loop.
  //   `sawNonIdle` — whether the store has been observed holding THIS doc at
  //                  any non-idle status. It is what lets the effect tell a
  //                  store that was reset out from under it (a re-open) apart
  //                  from one this component has simply not opened yet.
  const autoHistoryRef = useRef<{
    key: string;
    pages: number;
    opened: boolean;
    sawNonIdle: boolean;
  }>({
    key: "",
    pages: 0,
    opened: false,
    sawNonIdle: false,
  });

  useEffect(() => {
    if (signoffDocWs === null || signoffDocPath === null) return;
    const key = `${signoffDocWs}::${signoffDocPath}::${signoffDocVersion ?? ""}`;
    if (autoHistoryRef.current.key !== key) {
      autoHistoryRef.current = { key, pages: 0, opened: false, sawNonIdle: false };
    }
    if (!signoffNeedsHistory) return;

    const forThisDoc =
      historyState.status !== "idle" &&
      historyState.ws === signoffDocWs &&
      historyState.path === signoffDocPath;
    // A version ADVANCE on the document already loaded here (a marker write's
    // silent refresh — `docReadStore.silentRefresh` never touches the history
    // store) reset `opened` above while the store is still `loaded` for this
    // document. The `forThisDoc` branch below only pages; nothing there would
    // re-fetch. Open again from page 1 so the cached list is at least as new
    // as the read — the condition `currentVersionOrdinal`'s fallback needs.
    if (forThisDoc && !autoHistoryRef.current.opened && historyState.status === "loaded") {
      autoHistoryRef.current.opened = true;
      autoHistoryRef.current.pages = 0;
      void docHistoryStore.open(signoffDocWs, signoffDocPath, { trigger: "auto" });
      return;
    }
    if (!forThisDoc) {
      // Re-arm on an OBSERVED non-idle -> idle transition for the SAME
      // document. `loadDoc` resets this store on every open (see
      // connection-screens.tsx), and the tree leaf has no is-selected guard,
      // so a reader can re-open the document already on screen and drop the
      // store back to idle while this component — mounted without a key —
      // keeps its bookkeeping. Keying the reset on the document alone left
      // `opened` stuck true through that, and the badge lost its number for
      // the rest of the session.
      //
      // A bare `status === "idle"` check would double-fire instead: `open()`
      // sets "loading" synchronously, but this effect's `historyState`
      // snapshot is still the pre-open one on its next run in the same commit,
      // so it would issue a second page-1 fetch. Requiring an observed
      // non-idle first, and clearing the flag here, makes that impossible.
      //
      // This does mean a FAILED first page is retried when the reader re-opens
      // the document. That is intended and is not the retry loop the `opened`
      // latch forbids: a re-open is fresh intent, and nothing here re-fires
      // without one.
      if (historyState.status === "idle" && autoHistoryRef.current.sawNonIdle) {
        autoHistoryRef.current.pages = 0;
        autoHistoryRef.current.opened = false;
        autoHistoryRef.current.sawNonIdle = false;
      }
      if (!autoHistoryRef.current.opened) {
        autoHistoryRef.current.opened = true;
        // trigger: "auto" — the panel is closed, so nothing this load produces
        // is on screen. It keeps the store's telemetry honest: a failure here
        // is not an error state anyone was shown, and these loads must not be
        // counted as a reader opening version history (WEB-005's signal).
        void docHistoryStore.open(signoffDocWs, signoffDocPath, { trigger: "auto" });
      }
      return;
    }
    // Every non-idle status counts — "failed" included — so the re-arm above
    // can recognise the reset that follows it.
    autoHistoryRef.current.sawNonIdle = true;
    // The panel toggle re-opens the store from page 1 on every expand, which
    // discards the pages accumulated here. Observing that restart resets the
    // budget, so a reader who opens the panel after an auto-load does not end
    // up with a spent counter and a permanently un-numbered badge.
    if (historyState.status === "loading") {
      autoHistoryRef.current.pages = 0;
      return;
    }
    if (historyState.status !== "loaded") return;
    if (historyState.loadingMore) return;
    // nextCursor null = the history is complete, which is all the ordinal
    // needs. searchTruncated means the daemon stopped SEARCHING rather than
    // running out of versions: continuing cannot promise to reach the end, so
    // stop and leave the badge honestly unnumbered.
    if (historyState.nextCursor === null || historyState.searchTruncated) return;
    // Five pages of the daemon's default 100 covers any document a person
    // actually reads while keeping an unasked-for background fetch bounded:
    // a badge is worth a few requests, never an unbounded walk of a capture
    // repo with hundreds of thousands of commits. Past the cap the ordinal is
    // omitted, exactly as it was before this effect existed, and the panel is
    // still there for a reader who wants the whole list.
    if (autoHistoryRef.current.pages >= MAX_AUTO_HISTORY_PAGES - 1) return;
    autoHistoryRef.current.pages += 1;
    void docHistoryStore.loadMore();
  }, [
    signoffDocWs,
    signoffDocPath,
    signoffDocVersion,
    signoffNeedsHistory,
    historyState,
    docHistoryStore,
  ]);

  return {
    historyState,
  };
}
