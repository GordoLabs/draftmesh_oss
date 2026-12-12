import { useSyncExternalStore } from "react";
import type { WorkspaceMapState, WorkspaceMapStore } from "./workspace-map-store";

/** Subscribe a component to the workspace-map state machine. */
export function useWorkspaceMap(store: WorkspaceMapStore): WorkspaceMapState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
