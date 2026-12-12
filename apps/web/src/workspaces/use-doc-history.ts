import { useSyncExternalStore } from "react";
import type { DocHistoryState, DocHistoryStore } from "./doc-history-store";

/** Subscribe a component to the document history state machine. */
export function useDocHistory(store: DocHistoryStore): DocHistoryState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
