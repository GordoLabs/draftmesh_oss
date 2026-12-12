// The shell's binding of the selected document to the document live socket.
//
// A document switch must RETARGET the workspace-wide socket, not reconnect it:
//   - while the newly selected document is still loading, the target is
//     cleared but the socket is kept (`keepSocket`), so no frame for the old
//     document can refresh it over the new selection;
//   - once the new document is loaded it becomes the target;
//   - only "nothing selected" and unmount tear the socket down.
// The unmount teardown lives in its own effect: an effect cleanup that runs on
// every dependency change would detach the socket on every switch.

import { useEffect } from "react";
import type { DocumentEventSubscriptionStore } from "./document-event-subscription-store";

export function useDocumentLiveTarget(
  store: Pick<DocumentEventSubscriptionStore, "setDocument">,
  workspaceId: string | null,
  path: string | null,
  loaded: boolean,
): void {
  useEffect(() => {
    if (workspaceId === null || path === null) store.setDocument(null);
    else if (loaded) store.setDocument({ workspaceId, path });
    else store.setDocument(null, { keepSocket: true });
  }, [store, workspaceId, path, loaded]);

  // setDocument(null), never stop(): StrictMode re-runs this on a live mount.
  useEffect(() => () => store.setDocument(null), [store]);
}
