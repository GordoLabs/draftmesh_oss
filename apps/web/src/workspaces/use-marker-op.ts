import { useSyncExternalStore } from "react";
import type { MarkerOpState, MarkerOpStore } from "./marker-op-store";

/** Subscribe a component to the marker-op state machine. */
export function useMarkerOp(store: MarkerOpStore): MarkerOpState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
