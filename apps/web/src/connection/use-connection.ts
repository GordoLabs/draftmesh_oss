import { useSyncExternalStore } from "react";
import type { ConnectionState, ConnectionStore } from "./connection-store";

/** Subscribe a component to the connection state machine. */
export function useConnection(store: ConnectionStore): ConnectionState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
