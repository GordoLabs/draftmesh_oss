import { useSyncExternalStore } from "react";
import type { InboxState, InboxStore } from "./inbox-store";

/** Subscribe a component to the inbox state machine. */
export function useInbox(store: InboxStore): InboxState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
