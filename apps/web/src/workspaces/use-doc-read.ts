import { useSyncExternalStore } from "react";
import type { DocReadState, DocReadStore } from "./doc-read-store";

/** Subscribe a component to the document read state machine. */
export function useDocRead(store: DocReadStore): DocReadState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
