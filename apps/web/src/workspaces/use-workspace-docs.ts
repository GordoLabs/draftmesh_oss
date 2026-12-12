// Subscribe to ONE workspace's drained document list, tolerating `ws === null`.
//
// The command palette ranks file names client-side (search-store.ts) over the
// list docs-store has already drained, so it needs the live `docs` array for
// the selected workspace — including the pages that land WHILE the palette is
// open. useDocs(store) can't be used directly for that, because the store only
// exists once a workspace is selected and hooks can't be called conditionally.
//
// Pass `null` to opt out entirely: `ensureWorkspace` has a side effect (it
// creates the store, issues the first page GET, and emits web.tree.expand), so
// the caller decides when that is warranted. The shell passes the selected
// workspace only while the palette is open. In practice the Files pane has
// usually ensured it already — ensureWorkspace is idempotent and returns the
// existing store without a second GET — but on a collapsed Files pane opening
// the palette is what warms the list, which is the behavior we want.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { DocListItem } from "@draftmesh/contracts";
import type { DocsState, DocsStore } from "./docs-store";
import type { DocTreeStore } from "./doc-tree-store";

const EMPTY_DOCS: readonly DocListItem[] = [];
const IDLE: DocsState = { status: "idle" };

export interface WorkspaceDocs {
  docs: readonly DocListItem[];
  /**
   * The list is not complete yet — the first page is in flight, the store has
   * not been created, or a later page is still draining.
   *
   * Reported separately because an empty `docs` means two different things, and
   * a consumer that conflates them tells the user "no matching file names" for
   * a query that will match in 40ms. Same distinction the search store draws
   * between textState "idle" and a loaded-with-zero-hits result.
   */
  loading: boolean;
}

export function useWorkspaceDocs(treeStore: DocTreeStore, ws: string | null): WorkspaceDocs {
  // ensureWorkspace is a side effect, so it runs in an effect rather than in
  // render (or a useMemo, which React may re-run or discard at will).
  const [store, setStore] = useState<DocsStore | null>(null);
  useEffect(() => {
    setStore(ws === null ? null : treeStore.ensureWorkspace(ws));
  }, [treeStore, ws]);

  const subscribe = useCallback(
    (listener: () => void) => (store === null ? () => {} : store.subscribe(listener)),
    [store]
  );
  const getSnapshot = useCallback(() => (store === null ? IDLE : store.getState()), [store]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // `docs` identity is stable between store notifications (the store hands out
  // a new state object per change and the same `docs` array within one), so it
  // is safe to use as a useEffect dependency in the consumer. The wrapper
  // object is rebuilt each render, so consumers must depend on `.docs`, never
  // on the object itself.
  //
  // `idle` counts as loading: it is the one-tick window before the effect above
  // has handed over a store, plus the moment right after ensureWorkspace before
  // open() commits — never a genuine "this workspace has no files" answer.
  // A `failed` list is NOT loading: name ranking simply has nothing to rank,
  // and the Files tree is where that failure is reported with its retry.
  const docs = state.status === "loaded" ? state.docs : EMPTY_DOCS;
  const loading =
    ws !== null &&
    (state.status === "idle" ||
      state.status === "loading" ||
      (state.status === "loaded" && state.nextCursor !== null) ||
      // Warm cache showing while the fresh list is still draining: renderable,
      // but not yet the complete answer, so ranking still reports "loading".
      (state.status === "loaded" && state.revalidating === true));
  return { docs, loading };
}
