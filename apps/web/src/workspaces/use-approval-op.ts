import { useSyncExternalStore } from "react";
import type { ApprovalOpStore, ApprovalOpState } from "./approval-op-store";

/** Subscribe a component to the approval-op state machine. */
export function useApprovalOp(store: ApprovalOpStore): ApprovalOpState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
