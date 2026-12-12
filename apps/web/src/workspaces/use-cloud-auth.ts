import { useSyncExternalStore } from "react";
import type { CloudAuthStore, CloudAuthState } from "./cloud-auth-store";

/** Subscribe a component to the cloud auth state machine. */
export function useCloudAuth(store: CloudAuthStore): CloudAuthState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
