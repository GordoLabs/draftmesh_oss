import { useSyncExternalStore } from "react";
import type { IdentityStore, IdentityState } from "./identity-store";

/** Subscribe a component to the identity state machine. */
export function useIdentity(store: IdentityStore): IdentityState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
