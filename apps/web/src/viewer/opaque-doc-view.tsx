// The opaque-document viewer shell (#141): one chrome for every
// `encoding: "binary"` format — title bar, Download, version history, and a
// read-only preview slot that per-format renderers plug into via
// renderer-registry.ts.
//
// This component is a genuinely SEPARATE sibling of DocumentView, mounted by
// the descriptor branch in connection-screens.tsx: it contains no CodeMirror,
// no Tiptap, and no string buffer — raw bytes can never reach a text surface
// because none exists here (the guarantee is structural, not a guard).
//
// MARKER AFFORDANCES ARE OMITTED, not gated: no comments toggle, no
// ApprovalControls, no selection bubble, no marker layers, no
// Suggesting/Editing modes, no export menu, no DocMode at all. The shared
// justification is contracts' `supportsMarkers` — every binary row is
// `supportsMarkers: false`, the daemon refuses marker writes regardless (the
// gate is honesty, not security), and the JSON precedent (document-view.tsx's
// "single gate for every marker-ish affordance") is the documented reasoning.
// Doc-level comments on binary docs are explicitly deferred by the issue.
//
// History reuses the shared HistoryPanel as-is: list + restore
// (rollback-as-new-version, offered only at an `edit` ceiling — #1185) work
// day one; version PREVIEW is string-typed and
// deferred until a byte-typed version door is designed, so the panel gets a
// no-op onPreviewContent and `dirty={false}` (the shell is read-only).

import { Component, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { JSX, ReactNode } from "react";
import { capabilityAtLeast, docFormatForPath } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { DocHistoryStore } from "../workspaces/doc-history-store";
import { downloadDocBytes } from "../workspaces/doc-download";
import type { ListFailure } from "../workspaces/list-failure";
import { HistoryPanel } from "../ui/history-panel";
import { RETRY_BUTTON_CLASSES } from "../ui/workspace-screens";
import { ClockIcon } from "../ui/icons";
import { NavTrailControls } from "../ui/nav-trail-controls";
import type { NavTrailItem } from "../ui/nav-stack";
import type { OpaqueDocStore, OpaqueViewState } from "./opaque-doc-store";

/** Human-readable byte size for the title bar ("512 B", "24.3 KB", "1.2 MB"). */
export function formatByteSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1000_000).toFixed(1)} MB`;
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

function useOpaqueDoc(store: OpaqueDocStore): OpaqueViewState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

/**
 * Error boundary around the preview slot: a renderer throwing mid-render lands
 * in the shell's uniform fallback (via store.renderFailed()) rather than
 * unmounting the shell.
 */
class PreviewBoundary extends Component<
  { onRenderFailed: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(): void {
    this.props.onRenderFailed();
  }

  override render(): ReactNode {
    // The store flips to "fallback" on the next tick; render nothing while
    // React settles rather than re-rendering the thrower.
    return this.state.failed ? null : this.props.children;
  }
}

function FailureView(props: { failure: ListFailure; onRetry: () => void }): JSX.Element {
  return (
    <div role="alert" className="px-6 py-10 text-center">
      <p className="text-sm text-zinc-600">
        {props.failure.kind === "envelope"
          ? props.failure.envelope.message
          : "Can't reach DraftMesh right now."}
      </p>
      {props.failure.kind !== "envelope" || props.failure.envelope.retryable ? (
        <button type="button" onClick={props.onRetry} className={RETRY_BUTTON_CLASSES}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** The uniform renderer-side fallback (INV-4): identical copy for absent
 *  renderer, chunk-load rejection and render/parse failure — no error text,
 *  no codes, no bytes. */
function FallbackView(props: { onDownload: () => void }): JSX.Element {
  return (
    <div data-dm-opaque-fallback role="status" className="px-6 py-10 text-center">
      <p className="text-sm text-zinc-600">No preview for this file type</p>
      <button type="button" onClick={props.onDownload} className={RETRY_BUTTON_CLASSES}>
        Download
      </button>
    </div>
  );
}

export function OpaqueDocView(props: {
  store: OpaqueDocStore;
  docHistoryStore: DocHistoryStore;
  ws: string;
  path: string;
  request: DaemonRequest;
  onBack: () => void;
  canGoBack: boolean;
  /** Issue #883: the same Forward / trail / jump cluster as DocumentView. */
  onForward?: () => void;
  canGoForward?: boolean;
  trail?: NavTrailItem[];
  onJumpTo?: (index: number) => void;
  verifiedAccount?: boolean;
}): JSX.Element {
  const { store, docHistoryStore, ws, path, request } = props;
  const state = useOpaqueDoc(store);
  // NavTrailControls publishes its cluster here for DocumentView's header fit;
  // this bar has no fit ladder, so the ref is only a sink.
  const navBackRef = useRef<HTMLElement | null>(null);

  // loadDoc (connection-screens) opens the store before this mounts; the
  // effect is the safety net for any mount path that didn't (direct renders,
  // tests). The ws/path match makes it a no-op after a loadDoc open, and
  // idempotent under StrictMode's double-invoke.
  useEffect(() => {
    const current = store.getState();
    if (current.phase === "idle" || current.ws !== ws || current.path !== path) {
      void store.open(ws, path);
    }
  }, [store, ws, path]);

  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // Collapse the panel when the shell rebinds to a different doc (mirrors
  // DocumentView's isDifferentDoc reset).
  useEffect(() => {
    setHistoryExpanded(false);
    setDownloadError(null);
  }, [ws, path]);

  async function onDownload(): Promise<void> {
    setDownloadError(null);
    const outcome = await downloadDocBytes(request, ws, path);
    if (!outcome.ok) setDownloadError(outcome.message);
  }

  const meta =
    state.phase === "fallback" ||
    state.phase === "preview_loading" ||
    state.phase === "load_error" ||
    state.phase === "ready"
      ? state.meta
      : null;

  const format = docFormatForPath(path);

  // Issue #1185 D6: Restore is an `edit` act — the server refuses `rollback`
  // below it — so a view/comment/suggest grantee is not offered the verb. The
  // ceiling is the doc GET's `x-dm-capability` echo, exactly as DocumentView's
  // `canEditByCapability`; absent (an owner, the local daemon, an older host,
  // or metadata not yet loaded) it caps nothing, so Restore is hidden only
  // where the read ceiling is KNOWN to be below edit.
  const capabilityCeiling = meta?.capability ?? null;
  const canEditByCapability =
    capabilityCeiling === null || capabilityAtLeast(capabilityCeiling, "edit");

  let body: JSX.Element;
  switch (state.phase) {
    case "idle":
    case "meta_loading":
      body = (
        <p role="status" aria-busy="true" className="px-6 py-10 text-center text-sm text-zinc-500">
          Opening…
        </p>
      );
      break;
    case "meta_failed":
      body = <FailureView failure={state.failure} onRetry={() => store.retry()} />;
      break;
    case "fallback":
      body = <FallbackView onDownload={() => void onDownload()} />;
      break;
    case "preview_loading":
      body = (
        <p role="status" aria-busy="true" className="px-6 py-10 text-center text-sm text-zinc-500">
          Loading preview…
        </p>
      );
      break;
    case "load_error":
      // A NETWORK failure fetching bytes — transient, so Retry (unlike every
      // renderer-side failure, which is the uniform fallback above).
      body = (
        <div role="alert" data-dm-opaque-load-error className="px-6 py-10 text-center">
          <p className="text-sm text-zinc-600">Couldn&apos;t load the document.</p>
          <div className="mt-2 flex items-center justify-center gap-2">
            <button type="button" onClick={() => store.retry()} className={RETRY_BUTTON_CLASSES + " mt-0"}>
              Try again
            </button>
            <button type="button" onClick={() => void onDownload()} className={RETRY_BUTTON_CLASSES + " mt-0"}>
              Download
            </button>
          </div>
        </div>
      );
      break;
    case "ready": {
      const Renderer = state.renderer;
      body = (
        <div data-dm-opaque-preview className="min-h-0 flex-1 overflow-auto px-6 py-4">
          <PreviewBoundary onRenderFailed={() => store.renderFailed()}>
            <Renderer bytes={state.bytes} path={path} format={format} />
          </PreviewBoundary>
        </div>
      );
      break;
    }
  }

  return (
    <div
      data-dm-opaque-shell
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-zinc-100 px-6"
    >
      {/* Title bar — same visual family as DocumentView's data-dm-doc-bar. */}
      <div data-dm-doc-bar className="sticky top-0 z-30 bg-zinc-100 pt-6 pb-2">
        <div className="flex flex-wrap items-center gap-3" role="toolbar" aria-label="Document actions">
          {/* Issue #883: the document header's navigation cluster — Back, its
              trail caret and Forward — with the same labels. */}
          <NavTrailControls
            backRef={navBackRef}
            canGoBack={props.canGoBack}
            onBack={props.onBack}
            canGoForward={props.canGoForward === true}
            {...(props.onForward !== undefined ? { onForward: props.onForward } : {})}
            trail={props.trail ?? []}
            {...(props.onJumpTo !== undefined ? { onJumpTo: props.onJumpTo } : {})}
          />

          <div data-dm-doc-title className="min-w-0 flex-initial pr-1">
            <p className="truncate text-[13px] font-semibold leading-tight text-zinc-800" title={path}>
              {basename(path)}
            </p>
            <p className="truncate text-[11px] leading-tight text-zinc-400">
              {format.toUpperCase()}
              {meta !== null ? ` · ${formatByteSize(meta.byteSize)}` : ""}
              {path.includes("/") ? ` · ${path}` : ""}
            </p>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              data-dm-opaque-download
              onClick={() => void onDownload()}
              className="mt-0 inline-flex items-center rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
            >
              Download
            </button>
            <button
              type="button"
              aria-expanded={historyExpanded}
              aria-label={historyExpanded ? "Collapse version history" : "Version history"}
              onClick={() => {
                const opening = !historyExpanded;
                setHistoryExpanded(opening);
                // Lazy fetch, only on the collapsed→expanded transition — the
                // same discipline as DocumentView's history toggle.
                if (opening) void docHistoryStore.open(ws, path);
              }}
              className={
                "mt-0 inline-flex items-center rounded-lg border px-2.5 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 " +
                (historyExpanded
                  ? "border-zinc-400 bg-zinc-200 text-zinc-900"
                  : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50")
              }
            >
              <ClockIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
        {downloadError !== null ? (
          <p role="alert" className="mt-2 text-xs text-red-700">
            {downloadError}
          </p>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 gap-4 overflow-hidden">
        {/* The preview slot (or its state view) — always the left column. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-t-lg border border-b-0 border-zinc-200 bg-white">
          {body}
        </div>

        {historyExpanded ? (
          <div className="shrink-0 self-start sticky top-0 max-h-full overflow-y-auto">
            <div className="dm-section-label flex w-full items-center justify-between gap-2 px-1 py-1">
              <span>Version history</span>
            </div>
            <HistoryPanel
              docHistoryStore={docHistoryStore}
              ws={ws}
              path={path}
              // The shell is read-only — there is never a dirty buffer to guard.
              dirty={false}
              request={request}
              verifiedAccount={props.verifiedAccount ?? false}
              // Binary version preview is deferred (the version door answers
              // the metadata envelope, not bytes) — list + restore work today.
              onPreviewContent={() => {}}
              // …and for the same reason `currentContent` is OMITTED here
              // rather than filled with something plausible. This shell holds
              // an opaque document: there is no text "current" side to put
              // beside a version, and the door would not answer the version's
              // side either. Absent, the row simply offers no "Compare with
              // current" link — which is the honest outcome, not a degraded
              // one. DocumentView (the markdown surface) passes its saved
              // bytes; this mount stays without.
              canRestore={canEditByCapability}
              onRestored={() => {
                void store.open(ws, path);
                void docHistoryStore.open(ws, path);
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
