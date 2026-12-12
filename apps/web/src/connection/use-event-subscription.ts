import { useSyncExternalStore } from "react";
import type {
  EventSubscriptionState,
  EventSubscriptionStore,
} from "./event-subscription-store";

/**
 * Subscribe a component to the event-subscription store's liveness status.
 *
 * Exposes the status only — components that need to react to daemon events
 * register via store.onEvent(), not this hook. This hook is for UI that
 * wants to render the liveness indicator (e.g. a connection-status badge)
 * without being gated on it.
 */
export function useEventSubscription(
  store: EventSubscriptionStore
): EventSubscriptionState {
  return useSyncExternalStore(
    store.subscribe,
    store.getState,
    store.getState
  );
}
