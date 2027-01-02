// A listing carries a document's title only once the host has built the
// workspace map, and reading a listing never builds it. The landing page reads
// the map anyway; arriving straight at a document, or creating, renaming or
// moving one, leaves rows named by file. So when a complete listing has Markdown
// documents without a title, ask for the map once and list again.

import { useEffect, useRef } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import type { DocTreeStore } from "./doc-tree-store";
import { mapPath } from "./workspace-map-store";

/** `ws` null: nothing to warm (no workspace, or the landing is doing it). */
export function useWarmDocTitles(treeStore: DocTreeStore, request: DaemonRequest, ws: string | null): void {
  // What was last asked for. A document that has no title even after the map was
  // built is the same answer next time, so the same set is never asked twice.
  const askedRef = useRef("");
  useEffect(() => {
    if (ws === null) return;
    let live = true;
    let unsubscribeDocs: (() => void) | null = null;
    const attach = (): void => {
      const store = treeStore.getWorkspace(ws);
      if (store === undefined || unsubscribeDocs !== null) return;
      const check = (): void => {
        const state = store.getState();
        if (state.status !== "loaded" || state.ws !== ws || state.nextCursor !== null) return;
        if (state.loadingMore || state.revalidating === true) return;
        const untitled = state.docs.filter((doc) => doc.title === undefined && /\.(md|markdown)$/i.test(doc.path));
        if (untitled.length === 0) return;
        const key = [ws, ...untitled.map((doc) => doc.path)].join("\n");
        if (askedRef.current === key) return;
        askedRef.current = key;
        void request(mapPath(ws, ""), { cache: "no-store" })
          .then((res) => (res.ok && live ? store.refresh(ws) : undefined))
          // Titles are a nicety: without them the rows show file names.
          .catch(() => {});
      };
      unsubscribeDocs = store.subscribe(check);
      check();
    };
    const unsubscribeTree = treeStore.subscribe(attach);
    attach();
    return () => {
      live = false;
      unsubscribeTree();
      unsubscribeDocs?.();
    };
  }, [treeStore, request, ws]);
}
