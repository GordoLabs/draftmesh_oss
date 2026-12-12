import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DaemonRequest } from "../../connection/connection-store";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { DocTreeStore } from "../../workspaces/doc-tree-store";
import type { DocAssetContextValue, DocRefContextValue } from "../markdown-view";
import { createWorkspaceAssetFetcher } from "../../workspaces/asset-fetch";
import { createDocAssetCache } from "../../workspaces/asset-cache";
import { uploadImageAsset, type ImageUploader } from "../../workspaces/asset-upload";
import { createDocRefResolver, type DocRefResolver } from "../../workspaces/doc-ref-resolver";
import { imageUploadAvailable } from "../../workspaces/doc-owner-gates";

/**
 * The document context providers of `DocumentView` (image assets, the
 * doc-ref resolver, image upload), moved verbatim (#1407 Phase 3). Called at
 * the position the group held in the component: the asset-invalidate effect
 * must stay declared before the external-adopt effect.
 */
export function useDocContextProviders({
  request,
  state,
  props,
}: {
  request: DaemonRequest;
  state: DocReadState;
  props: { docTreeStore?: DocTreeStore };
}) {
  // ---------------------------------------------------------------------------
  // Image assets (issue #73). A document-relative `![](shots/foo.png)` cannot
  // be rendered as a bare <img src> — that fires a same-origin request against
  // the SPA route — so every rendering surface on this screen fetches through
  // the authed request closure and swaps in an object URL.
  //
  // MEMOIZED, deliberately: `DmImage` runs a fetch effect keyed on the
  // resolved path AND the fetcher identity, so a fresh closure per render
  // would re-fetch (and re-mint an object URL for) every image on the page on
  // every keystroke. Unlike `docLinkNavigation`, which has no effect, this
  // value's identity is load-bearing.
  // ---------------------------------------------------------------------------
  const assetWs = state.status === "loaded" ? state.ws : null;
  const assetDocPath = state.status === "loaded" ? state.path : null;
  const assetFetcher = useMemo(
    () => (assetWs === null ? null : createWorkspaceAssetFetcher(request, assetWs)),
    [request, assetWs]
  );
  // Issue #512: ONE object-URL cache per open document, shared by DmImage
  // and the PM image NodeView, so a rebuilt node gets
  // its image synchronously instead of refetching. Keyed on the document
  // alone — NOT on `assetFetcher`, whose identity follows `request` and may
  // churn while the document stays open; disposing then would revoke URLs
  // still on screen. The fetcher is read through a ref at fetch time instead.
  const assetFetcherRef = useRef(assetFetcher);
  assetFetcherRef.current = assetFetcher;
  const assetCache = useMemo(
    () =>
      assetWs === null || assetDocPath === null
        ? null
        : createDocAssetCache(async (p) => {
            const fetchAsset = assetFetcherRef.current;
            return fetchAsset === null ? null : fetchAsset(p);
          }),
    [assetWs, assetDocPath]
  );
  // The document-close point: switching document (or unmounting) revokes
  // every URL the cache minted. `dispose` is restartable — StrictMode's
  // setup → cleanup → setup on one instance leaves a working cache.
  useEffect(() => {
    if (assetCache === null) return;
    return () => assetCache.dispose();
  }, [assetCache]);
  // Round-1 verify F3: the open document REFRESHED (a silent refresh or a
  // marker-op re-read moved the read-store's version for this same doc). An
  // image may have been overwritten in place alongside it, so stop trusting
  // the cached bytes: idle entries go, and the next surface to ask for a
  // leased one reads it afresh (asset-cache.ts `invalidate`). Declared BEFORE
  // the external-adopt effect below so a widget that adopt rebuilds already
  // reads fresh. A local edit never moves the read-store, so an edit above an
  // image still reuses it (#512).
  const assetRefreshKeyRef = useRef<{ key: string; versionId: string; content: string } | null>(null);
  const assetRefreshKey = state.status === "loaded" ? `${state.ws}::${state.path}` : null;
  const assetRefreshVersion = state.status === "loaded" ? state.versionId : null;
  const assetRefreshContent = state.status === "loaded" ? state.content : null;
  useEffect(() => {
    if (assetRefreshKey === null || assetRefreshVersion === null || assetRefreshContent === null) {
      assetRefreshKeyRef.current = null;
      return;
    }
    const prev = assetRefreshKeyRef.current;
    assetRefreshKeyRef.current = {
      key: assetRefreshKey,
      versionId: assetRefreshVersion,
      content: assetRefreshContent,
    };
    if (prev === null || prev.key !== assetRefreshKey) return;
    if (prev.versionId === assetRefreshVersion && prev.content === assetRefreshContent) return;
    assetCache?.invalidate();
  }, [assetRefreshKey, assetRefreshVersion, assetRefreshContent, assetCache]);
  const docAssets = useMemo<DocAssetContextValue | null>(
    () =>
      assetDocPath === null || assetFetcher === null
        ? null
        : { currentDocPath: assetDocPath, fetchAsset: assetFetcher, cache: assetCache ?? undefined },
    [assetDocPath, assetFetcher, assetCache]
  );

  // Issue #883 (spec D2): autodetected document references are links only
  // when the open workspace's document list names their target. The list is
  // the one the shell's tree already loaded (useMovedDoc's subscription
  // shape) — this adds no request. The basename rung needs a COMPLETE list:
  // a cached (revalidating), still-paging or partially-failed list is partial.
  const docRefWs = state.status === "loaded" ? state.ws : null;
  const docRefTree = props.docTreeStore ?? null;
  const subscribeDocRefTree = useCallback(
    (listener: () => void) => docRefTree?.subscribe(listener) ?? (() => {}),
    [docRefTree]
  );
  const getDocRefDocsStore = useCallback(
    () => (docRefTree === null || docRefWs === null ? undefined : docRefTree.getWorkspace(docRefWs)),
    [docRefTree, docRefWs]
  );
  const docRefDocsStore = useSyncExternalStore(subscribeDocRefTree, getDocRefDocsStore, getDocRefDocsStore);
  const subscribeDocRefDocs = useCallback(
    (listener: () => void) => docRefDocsStore?.subscribe(listener) ?? (() => {}),
    [docRefDocsStore]
  );
  const getDocRefDocsState = useCallback(() => docRefDocsStore?.getState() ?? null, [docRefDocsStore]);
  const docRefDocsState = useSyncExternalStore(subscribeDocRefDocs, getDocRefDocsState, getDocRefDocsState);
  const docRefResolver = useMemo<DocRefResolver | null>(() => {
    if (docRefDocsState === null || docRefDocsState.status !== "loaded" || docRefDocsState.ws !== docRefWs) {
      return null;
    }
    const complete =
      docRefDocsState.revalidating !== true &&
      !docRefDocsState.loadingMore &&
      docRefDocsState.nextCursor === null &&
      docRefDocsState.loadMoreFailure === undefined;
    return createDocRefResolver({ docs: docRefDocsState.docs, complete });
  }, [docRefDocsState, docRefWs]);
  const docRefFromPath = state.status === "loaded" ? state.path : null;
  const docRefContext = useMemo<DocRefContextValue>(
    () => ({ resolver: docRefResolver, fromDocPath: docRefFromPath }),
    [docRefResolver, docRefFromPath]
  );

  // Issue #473 (spec D8): image paste/drop/pick on the Editing and Code
  // surfaces. One uploader for both editors, so the feedback lives here:
  // `imageUploadsInFlight` drives a polite status line and a failure's
  // message stays up until the next upload starts or the user dismisses it.
  // The editors insert nothing on failure. Keyed on the loaded document, so
  // an upload finishing after a doc switch still writes next to the document
  // it was pasted into.
  //
  // #1481: and its feedback stays with that document too. The uploader and
  // the error handler are each bound to the document they were made for
  // (`assetKey`); progress is counted per document, and a report or a
  // start-of-upload clear from a document that is no longer the open one is
  // dropped — never shown over the new document, where its relative link
  // (`images/x.png`) would point somewhere else.
  const assetKey = assetWs === null || assetDocPath === null ? null : JSON.stringify([assetWs, assetDocPath]);
  const assetKeyRef = useRef(assetKey);
  assetKeyRef.current = assetKey;
  const [imageUploadsInFlightByDoc, setImageUploadsInFlightByDoc] = useState<Readonly<Record<string, number>>>({});
  const imageUploadsInFlight = assetKey === null ? 0 : (imageUploadsInFlightByDoc[assetKey] ?? 0);
  const [imageUploadError, setImageUploadError] = useState<string | null>(null);
  const imageUploadPermitted =
    state.status === "loaded" &&
    imageUploadAvailable({
      capabilityCeiling: state.capability ?? null,
      imageUploadAllowed: state.imageUploadAllowed,
    });
  const imageUploader = useMemo<ImageUploader | null>(() => {
    if (!imageUploadPermitted || assetWs === null || assetDocPath === null || assetKey === null) return null;
    const countInFlight = (delta: number): void =>
      setImageUploadsInFlightByDoc((byDoc) => {
        const next = { ...byDoc };
        const n = Math.max(0, (next[assetKey] ?? 0) + delta);
        if (n === 0) delete next[assetKey];
        else next[assetKey] = n;
        return next;
      });
    return async (file) => {
      if (assetKeyRef.current === assetKey) setImageUploadError(null);
      countInFlight(1);
      try {
        return await uploadImageAsset({ request, ws: assetWs, docPath: assetDocPath, file });
      } finally {
        countInFlight(-1);
      }
    };
  }, [request, assetWs, assetDocPath, assetKey, imageUploadPermitted]);
  const handleImageUploadError = useCallback(
    (message: string) => {
      if (assetKey === null || assetKeyRef.current !== assetKey) return;
      setImageUploadError(message);
    },
    [assetKey]
  );
  useEffect(() => {
    setImageUploadError(null);
  }, [assetWs, assetDocPath]);

  return {
    docAssets,
    docRefResolver,
    docRefFromPath,
    docRefContext,
    imageUploadsInFlight,
    imageUploadError,
    setImageUploadError,
    imageUploader,
    handleImageUploadError,
  };
}
