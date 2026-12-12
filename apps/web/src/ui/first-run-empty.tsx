// The first-run empty state for a workspace that holds no documents yet: one
// compact card above the landing with the two ways a workspace fills — write
// the first document, or connect an agent that can write here.
//
// Shown ONLY when the workspace's document list has finished loading and is
// empty. A list still in flight, still draining, revalidating a cached copy,
// or failed is not "empty", and the card never claims it is.

import { useCallback, useSyncExternalStore, type JSX } from "react";
import type { DaemonRequest } from "../connection/connection-store";
import type { DocTreeStore } from "../workspaces/doc-tree-store";
import type { CloudAuthStore } from "../workspaces/cloud-auth-store";
import { isOwner, useInstanceCaller } from "../settings/instance-caller";
import { writeSettingsRoute } from "../settings/settings-route";
import { openHelpTopic } from "./help-link";

export interface FirstRunEmptyProps {
  onNewDocument: () => void;
  /** null: the caller is not an owner, so the card links to Help instead. */
  onConnectAgent: (() => void) | null;
}

export function FirstRunEmpty(props: FirstRunEmptyProps): JSX.Element {
  return (
    <section
      aria-labelledby="dm-first-run-title"
      data-dm-first-run-empty=""
      className="w-full max-w-xl rounded-lg border border-zinc-200 bg-white px-4 py-3"
    >
      <h2 id="dm-first-run-title" className="text-sm font-semibold text-zinc-800">
        Nothing here yet
      </h2>
      <p className="mt-1 text-[13px] text-zinc-600">
        Create your first document, or connect an agent so it can write here.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={props.onNewDocument}
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:ring-offset-2"
        >
          Create your first document
        </button>
        {props.onConnectAgent !== null ? (
          <button
            type="button"
            onClick={props.onConnectAgent}
            className="rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-[13px] font-medium text-zinc-800 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            Connect an agent
          </button>
        ) : (
          <button
            type="button"
            onClick={() => openHelpTopic("ai-assistants")}
            className="dm-hit-target text-[13px] font-medium text-zinc-600 underline underline-offset-2 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            How agents connect
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * True iff `ws`'s document list has LOADED, completely, with zero documents.
 * Reads the per-workspace store without creating one: whoever shows the
 * landing has already ensured it.
 */
export function useDocListLoadedEmpty(treeStore: DocTreeStore, ws: string | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (ws === null) return () => {};
      let inner: (() => void) | undefined = treeStore.getWorkspace(ws)?.subscribe(listener);
      // The workspace's store may not exist yet: the registry notifies when it
      // is first ensured, and the per-workspace subscription starts then.
      const outer = treeStore.subscribe(() => {
        if (inner === undefined) inner = treeStore.getWorkspace(ws)?.subscribe(listener);
        listener();
      });
      return () => {
        outer();
        inner?.();
      };
    },
    [treeStore, ws]
  );
  const getSnapshot = useCallback((): boolean => {
    if (ws === null) return false;
    const state = treeStore.getWorkspace(ws)?.getState();
    return (
      state !== undefined &&
      state.status === "loaded" &&
      state.ws === ws &&
      state.nextCursor === null &&
      state.revalidating !== true &&
      state.docs.length === 0
    );
  }, [treeStore, ws]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface LandingFirstRunProps {
  request: DaemonRequest;
  cloudAuthStore: CloudAuthStore;
  onNewDocument: () => void;
}

/**
 * The shell's mount of {@link FirstRunEmpty}. The caller is loaded here, not
 * by the shell, so only an empty workspace asks who the caller is; the card
 * waits for that answer rather than flipping its agent action under the
 * reader.
 */
export function LandingFirstRun(props: LandingFirstRunProps): JSX.Element | null {
  const caller = useInstanceCaller(props.request, props.cloudAuthStore);
  if (caller.status === "loading") return null;
  return (
    <FirstRunEmpty
      onNewDocument={props.onNewDocument}
      onConnectAgent={isOwner(caller) ? () => writeSettingsRoute("agents") : null}
    />
  );
}
