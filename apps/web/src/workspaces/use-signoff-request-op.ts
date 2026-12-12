import { useSyncExternalStore } from "react";
import type { SignoffRequestOpStore, SignoffRequestOpState } from "./signoff-request-op-store";

/** Subscribe a component to the sign-off-request state machine. */
export function useSignoffRequestOp(store: SignoffRequestOpStore): SignoffRequestOpState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
