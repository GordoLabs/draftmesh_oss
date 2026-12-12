import { useSyncExternalStore } from "react";
import type { DocSaveState, DocSaveStore } from "./doc-save-store";

/** Subscribe a component to the document save state machine. */
export function useDocSave(store: DocSaveStore): DocSaveState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
