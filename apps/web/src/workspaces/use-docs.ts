import { useSyncExternalStore } from "react";
import type { DocsState, DocsStore } from "./docs-store";

/** Subscribe a component to the document-list state machine. */
export function useDocs(store: DocsStore): DocsState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
