import { useSyncExternalStore } from "react";
import type { SearchState, SearchStore } from "./search-store";

/** Subscribe a component to the command-palette search state machine. */
export function useSearch(store: SearchStore): SearchState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
