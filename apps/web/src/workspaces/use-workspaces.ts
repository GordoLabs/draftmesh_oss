import { useSyncExternalStore } from "react";
import type { WorkspacesState, WorkspacesStore } from "./workspaces-store";

/** Subscribe a component to the workspace-list state machine. */
export function useWorkspaces(store: WorkspacesStore): WorkspacesState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
