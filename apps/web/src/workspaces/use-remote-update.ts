import { useSyncExternalStore } from "react";
import type { RemoteUpdateState, RemoteUpdateStore } from "./remote-update-store";

/** Subscribe a component to the PULL-002 deferred remote-update state. */
export function useRemoteUpdate(store: RemoteUpdateStore): RemoteUpdateState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
