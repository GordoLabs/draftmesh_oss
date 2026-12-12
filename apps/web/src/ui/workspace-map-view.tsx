// The workspace landing page (issue #246, slices 5 + 7b): what the document
// area shows when a workspace is open and no document is.
//
// It is the SAME map an assistant reads through `read_workspace_map` — one
// route (`GET /v1/workspaces/{ws}/map?format=json`), one tree, rendered for a
// person: each document's title, one-line summary, size and last-modified
// time, each folder as one row with its count and description, the entry
// document's summary as the page lead. Walking into a folder asks the daemon
// for THAT folder's map, exactly as an agent does with `path`; nothing is
// expanded from a deeper fetch client-side.
//
// A person can rewrite any entry's summary in place (the pencil). The write
// goes to the map, never into the document — a sentence of metadata is not
// an edit worth a version, a sync and a review — and it is bound to the
// `contentHash` the entry was read at, so a summary can never describe text
// that has since changed: the daemon answers 412, the page re-reads the
// scope, and says so.
//
// Copy rules, as everywhere in the shell: the shared envelope message renders
// verbatim; an empty workspace is a success state ("No documents yet"), never
// an alert; a host without the map surface (501) gets the plain
// "Select a document" line the page replaced, not an error.

import { useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from "react";
import type {
  DocListItem,
  SkillInstallGate,
  WorkspaceKind,
  WorkspaceSummary,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { CurrentPrincipal } from "../workspaces/identity-store";
import type { ListFailure } from "../workspaces/list-failure";
import { useWorkspaceMap } from "../workspaces/use-workspace-map";
import {
  MAP_SUMMARY_MAX_LENGTH,
  type MapDirectory,
  type MapDoc,
  type MapNotice,
  type WorkspaceMapStore,
} from "../workspaces/workspace-map-store";
import { formatByteSize } from "../viewer/opaque-doc-view";
import { DocIcon, FolderIcon, PencilIcon, PlusIcon } from "./icons";
import { WorkspaceLandingHeader } from "./workspace-landing-header";
import { WorkspaceExportButton, type WorkspaceExportControl } from "./workspace-export-button";
import { WaitingOnOthersSection, WaitingSection, waitingItems, type WaitingRow } from "./waiting-section";
import { UpdatesSection } from "./updates-section";
import { RecentDocsSection } from "./recent-docs-section";
import { relativeTimeTitle } from "./relative-time";
import {
  DEFAULT_LANDING_LENS,
  getRememberedLandingLens,
  rememberLandingLens,
  type LandingLens,
} from "./landing-lens-memory";
import { docActivityFromInbox, docStateLine } from "../workspaces/doc-activity";
import { docDisplayTitle } from "../workspaces/doc-display-title";
import {
  partitionWaitingOnOthers,
  type InboxItem,
  type InboxSource,
  type UpdateItem,
} from "../inbox/inbox-partition";
import { SkillLanding } from "./skill-landing";
import { PageLanding, entryPageOf } from "./page-landing";
import {
  CANCEL_BUTTON_SM_CLASSES,
  CONFIRM_BUTTON_SM_CLASSES,
  ListErrorView,
  formatModifiedAt,
} from "./workspace-screens";
import { KnowledgeInventory, KnowledgeMetadata } from "./knowledge-inventory";

/** The line the landing page replaced; still what a map-less host shows. */
export const SELECT_A_DOCUMENT_COPY = "Select a document to read or edit.";

const QUIET_ICON_BUTTON =
  "shrink-0 rounded p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

const LINK_BUTTON =
  "rounded text-left hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

function lastSegment(path: string): string {
  const segments = path.split("/");
  return segments[segments.length - 1] ?? path;
}

/** Root, then each ancestor of `scope`, innermost last. */
function crumbsOf(scope: string): { label: string; path: string }[] {
  if (scope === "") return [];
  const out: { label: string; path: string }[] = [];
  let acc = "";
  for (const segment of scope.split("/")) {
    acc = acc === "" ? segment : `${acc}/${segment}`;
    out.push({ label: segment, path: acc });
  }
  return out;
}

/** One sentence for a failed map / facts call — the envelope's own words first. */
export function failureMessage(failure: ListFailure): string {
  switch (failure.kind) {
    case "envelope":
      return failure.envelope.message;
    case "malformed-response":
      return "DraftMesh returned an unexpected response.";
    case "truncated":
      return "The map came back incomplete.";
    case "unreachable":
      return "Can't reach DraftMesh right now.";
  }
}

/** What to say about where a summary came from — nothing for the automatic layers. */
export function summarySourceLabel(doc: MapDoc, principal: CurrentPrincipal | null | undefined): string | null {
  if (doc.contributedByYou === true) {
    const name = principal?.displayName;
    return name !== undefined && name !== "" ? `Written by ${name}` : "Written by you";
  }
  switch (doc.summarySource) {
    case "contributed":
      return "Contributed summary";
    case "frontmatter":
      return "From the document's frontmatter";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Summary field: read view with a pencil, or the inline editor.
// ---------------------------------------------------------------------------

/**
 * What the editor says a rewritten summary's lifetime is. The map lives in
 * the host's cache, and on both hosts that cache is durable — a file per
 * workspace on your own machine, a sealed database row on DraftMesh cloud
 * (issue #246, slice 6a) — so the promise is the same everywhere and needs
 * no host qualifier: the line lasts until the document's text changes.
 */
export const SUMMARY_LIFETIME_HINT =
  "Kept in the workspace map, not in the document. It stays until the document changes.";

function SummaryField(props: {
  doc: MapDoc;
  saving: boolean;
  principal: CurrentPrincipal | null | undefined;
  onSave: (summary: string) => Promise<boolean>;
}): JSX.Element {
  const { doc } = props;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(doc.summary);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  function begin(): void {
    setDraft(doc.summary);
    setEditing(true);
  }

  async function commit(): Promise<void> {
    const next = draft.trim();
    if (next === doc.summary) {
      setEditing(false);
      return;
    }
    // The store's outcome is on the page notice; the field only needs to
    // know whether to keep the draft (a retryable failure) or let go.
    const done = await props.onSave(next);
    if (done) setEditing(false);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void {
    if (e.key === "Escape") {
      e.preventDefault();
      setEditing(false);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void commit();
    }
  }

  if (editing) {
    return (
      <form
        className="mt-1"
        onSubmit={(e) => {
          e.preventDefault();
          void commit();
        }}
      >
        <textarea
          ref={textareaRef}
          aria-label={`Summary of ${doc.title}`}
          value={draft}
          maxLength={MAP_SUMMARY_MAX_LENGTH}
          rows={2}
          disabled={props.saving}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          className="block w-full resize-y rounded-md border border-zinc-300 bg-white px-2 py-1 text-[13px] text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:bg-zinc-50"
        />
        <div className="mt-1.5 flex items-center gap-2">
          <button type="submit" disabled={props.saving} className={CONFIRM_BUTTON_SM_CLASSES}>
            {props.saving ? "Saving…" : "Save summary"}
          </button>
          <button
            type="button"
            disabled={props.saving}
            onClick={() => setEditing(false)}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Cancel
          </button>
          <span className="ml-auto text-[11px] tabular-nums text-zinc-400">
            {draft.length}/{MAP_SUMMARY_MAX_LENGTH}
          </span>
        </div>
        <p className="mt-1 text-[11px] text-zinc-400">{SUMMARY_LIFETIME_HINT}</p>
      </form>
    );
  }

  const sourceLabel = summarySourceLabel(doc, props.principal);
  return (
    <div className="mt-0.5 flex items-start gap-1.5">
      <p className="min-w-0 flex-1 text-[13px] leading-5 text-zinc-600">
        {doc.summary !== "" ? (
          doc.summary
        ) : (
          <span className="italic text-zinc-400">No summary yet</span>
        )}
        {sourceLabel !== null ? (
          <span className="ml-2 text-[11px] text-zinc-400" data-dm-summary-source>
            {sourceLabel}
          </span>
        ) : null}
      </p>
      {/* No contentHash means the entry was built from the listing alone —
          there is nothing to bind a summary to, so the affordance is absent,
          never rendered-and-disabled. */}
      {doc.contentHash !== undefined ? (
        <button
          type="button"
          aria-label={`Edit summary of ${doc.title}`}
          title="Edit summary"
          onClick={begin}
          className={QUIET_ICON_BUTTON}
        >
          <PencilIcon className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function DocRow(props: {
  doc: MapDoc;
  now: number;
  saving: boolean;
  principal: CurrentPrincipal | null | undefined;
  onOpen: () => void;
  onSaveSummary: (summary: string) => Promise<boolean>;
}): JSX.Element {
  const { doc } = props;
  const meta: string[] = [];
  if (doc.byteSize !== undefined) meta.push(formatByteSize(doc.byteSize));
  if (doc.modifiedAt !== undefined) meta.push(formatModifiedAt(doc.modifiedAt));
  if (doc.headingCount > 0) meta.push(`${doc.headingCount} ${doc.headingCount === 1 ? "section" : "sections"}`);
  return (
    <li data-dm-map-doc={doc.path} className="border-b border-zinc-200 py-3 last:border-b-0">
      <div className="flex items-baseline justify-between gap-3">
        <button
          type="button"
          onClick={props.onOpen}
          title={doc.path}
          className={`${LINK_BUTTON} inline-flex min-w-0 items-center gap-1.5 text-[14px] font-medium text-zinc-900`}
        >
          <DocIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <span className="truncate">{doc.title}</span>
        </button>
        {meta.length > 0 ? (
          <span className="shrink-0 text-[11px] tabular-nums text-zinc-400">{meta.join(" · ")}</span>
        ) : null}
      </div>
      <SummaryField
        doc={doc}
        saving={props.saving}
        principal={props.principal}
        onSave={props.onSaveSummary}
      />
      <KnowledgeMetadata doc={doc} now={props.now} />
    </li>
  );
}

function FolderRow(props: { dir: MapDirectory; onOpen: () => void }): JSX.Element {
  const { dir } = props;
  const count = `${dir.docCount} ${dir.docCount === 1 ? "document" : "documents"}`;
  return (
    <li data-dm-map-folder={dir.path} className="border-b border-zinc-200 py-2.5 last:border-b-0">
      <button
        type="button"
        onClick={props.onOpen}
        title={dir.path}
        className={`${LINK_BUTTON} flex w-full items-baseline gap-1.5`}
      >
        <FolderIcon className="h-3.5 w-3.5 shrink-0 self-center text-zinc-400" />
        <span className="truncate text-[14px] font-medium text-zinc-800">{lastSegment(dir.path)}/</span>
        <span className="shrink-0 text-[11px] tabular-nums text-zinc-400">{count}</span>
      </button>
      {dir.description !== undefined && dir.description !== "" ? (
        <p className="mt-0.5 pl-5 text-[13px] leading-5 text-zinc-600">{dir.description}</p>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------

function NoticeLine(props: { notice: MapNotice; onDismiss: () => void }): JSX.Element {
  const { notice } = props;
  let text: string;
  switch (notice.kind) {
    case "changed":
      text = `${lastSegment(notice.path)} changed since the map was read, so your summary was not kept. The entry has been refreshed — try again against the current text.`;
      break;
    case "save-failed":
      text = `The summary could not be saved. ${failureMessage(notice.failure)}`;
      break;
    case "refresh-failed":
      text = `The map could not be refreshed; this is the last one read. ${failureMessage(notice.failure)}`;
      break;
  }
  return (
    <div
      role="status"
      aria-live="polite"
      data-dm-map-notice={notice.kind}
      className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900"
    >
      <p>{text}</p>
      <button
        type="button"
        onClick={props.onDismiss}
        aria-label="Dismiss"
        className="shrink-0 text-xs font-medium text-amber-800 hover:text-amber-900"
      >
        Dismiss
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// #773: the Workspace map view's entry and exit
// ---------------------------------------------------------------------------

/**
 * The secondary outline style shared by the "Workspace map" entry and the
 * "Close map" exit (and the Knowledge toggle). Both are plain buttons —
 * no `aria-pressed`, no `aria-expanded` — because each SWITCHES the page's view
 * rather than toggling a state on it (#773; it replaced the #406 Phase 3
 * "Folders | Map" segmented control).
 */
const SECONDARY_BUTTON =
  "inline-flex h-8 items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 text-[13px] font-medium text-zinc-700 hover:border-zinc-400 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

export function WorkspaceMapView(props: {
  store: WorkspaceMapStore;
  ws: string;
  /** The workspace's display name (its folder name); the root crumb and heading. */
  workspaceName: string | null;
  onOpenDoc: (ws: string, path: string) => void;
  currentPrincipal?: CurrentPrincipal | null;
  // -- issue #257 --------------------------------------------------------
  // Every field below is OPTIONAL: a host (or a test) that mounts this view
  // with the pre-#257 five props renders exactly the pre-#257 page. The
  // landing header appears when the shell supplies the workspace row; the
  // kind-specific bodies additionally need `request`.
  /** This workspace's row — the authority on kind / looksLike. */
  summary?: WorkspaceSummary | undefined;
  /** Every workspace the caller can see. Not read by this view; accepted for callers that still pass it. */
  visibleWorkspaces?: readonly WorkspaceSummary[];
  request?: DaemonRequest;
  onSetKind?: (kind: WorkspaceKind | null) => void | Promise<void>;
  /** Issue #707: set a skill workspace's install gate (owner only). */
  onSetSkillInstallGate?: (gate: SkillInstallGate) => void | Promise<void>;
  /** Navigate to another workspace's landing page. Not read by this view; accepted for callers that still pass it. */
  onOpenWorkspace?: (ws: string) => void;
  /** A failed kind mutation, rendered verbatim under the header. */
  factsError?: string | null;
  /** A kind mutation is in flight — the header's controls disable. */
  factsBusy?: boolean;
  // -- epic #406 Phase 2 -------------------------------------------------
  // Every field below is OPTIONAL under the same rule as the #257 block: a
  // caller that passes none renders the map exactly as Phase 1 left it. What
  // they add is the ROOT landing — "Waiting on you", "Recently edited" and
  // the New-document action. None of them reaches a
  // folder drill-in, which is unchanged.
  /**
   * The open workspace's PARTITIONED inbox, from the one workspace-wide sweep
   * the shell runs. Empty is a real "nothing waiting"; the section self-hides.
   */
  inboxItems?: readonly InboxItem[];
  /**
   * The RAW sweep rows those items were partitioned from (`InboxState.sources`).
   *
   * Separate from `inboxItems` because the two answer different questions and
   * must not be collapsed: the partition says what is waiting on THIS VIEWER,
   * these say what is open on the DOCUMENT. "3 open" beside a row is the
   * second — the same number the document header prints — and deriving it from
   * the partition showed "1 open" on a document carrying eight open threads
   * because seven of them named somebody else. Absent, the row falls back to
   * counting the viewer's own items, which is what Phase 2 shipped with.
   */
  inboxSources?: readonly InboxSource[];
  /**
   * #1167: the shell's Updates list (`partitionUpdates`), computed once and
   * shared with the bell. Rendered as-is, never re-partitioned here.
   */
  updates?: readonly UpdateItem[];
  /**
   * #1167 D6: the workspace is one only the viewer can reach — "Waiting on
   * others" is headed "Still open". The shell decides it; absent is "no".
   */
  soloWorkspace?: boolean;
  /** The workspace's drained document list — titles, mtimes, and "Recently edited". */
  docsList?: readonly DocListItem[];
  /** #1190: `docsList` is still draining/revalidating (useWorkspaceDocs' `loading`). Absent ⇒ complete. */
  docsListLoading?: boolean;
  /** The clock every relative time on this render is measured from. */
  now?: number;
  /** Fixed Knowledge expiry clock for deterministic tests; production omits it. */
  knowledgeNow?: number;
  /** Open a document AT an inbox item's marker (the deep-link path). Only
   *  the path and the marker are read, so a "Waiting on others" row (issue
   *  #469) opens through the same door. */
  onOpenWaitingItem?: (item: Pick<InboxItem, "docPath"> & Partial<Pick<InboxItem, "marker">>) => void;
  /**
   * #1203 U4: the shell's ONE `waitingRows`. Absent, "Waiting on you" is
   * `waitingItems(inboxItems)`. The docPath map below stays on marker items.
   */
  waitingRows?: readonly WaitingRow[];
  /** The landing's primary action. Absent ⇒ no New-document button (storage#90). */
  onNewDocument?: () => void;
  /**
   * #1579/#1580: the workspace zip export. Present only for a caller who may
   * export this workspace; absent ⇒ no control at all.
   */
  workspaceExport?: WorkspaceExportControl;
  /** Reconcile list decoration after this caller's root map finishes warming. */
  onRootMapWarm?: (ws: string) => void;
}): JSX.Element {
  const { store, ws } = props;
  const state = useWorkspaceMap(store);

  // Mount / workspace change: fetch the root. Coming back from a document to a
  // map already held for this workspace keeps the folder the person was in
  // and re-reads it in the background — documents may have changed meanwhile.
  useEffect(() => {
    const current = store.getState();
    if (current.status === "loaded" && current.ws === ws) {
      void store.refresh();
    } else if (current.status !== "loading" || current.ws !== ws) {
      void store.open(ws, "");
    }
  }, [store, ws]);

  // #406 Phase 2. These hooks sit ABOVE the four early returns below — the
  // loading / failed / unavailable arms return before any of this is used, and
  // a hook that only runs on the loaded arm is a hook-order violation.
  const rootMapLoaded = state.status === "loaded" && state.ws === ws && state.scope === "";
  const rootKnowledge = rootMapLoaded ? state.map.knowledge : props.summary?.knowledge;
  const hasRootKnowledge = rootKnowledge !== undefined;
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  useEffect(() => {
    setKnowledgeOpen(hasRootKnowledge);
  }, [ws, hasRootKnowledge]);

  // #773 (was #406 Phase 3's Folders | Map lens): which of the root's two
  // views is showing — the Folders landing or the secondary Workspace map view.
  // It SURVIVES a workspace change — it is
  // remembered per workspace for the session, so walking away to another
  // workspace and back returns the reader to the view they were reading in. The
  // state mirrors the module map rather than reading it on every render so a
  // click repaints; the effect re-seeds it whenever `ws` changes, which is the
  // only time the two can disagree.
  const [lens, setLens] = useState<LandingLens>(
    () => getRememberedLandingLens(ws) ?? DEFAULT_LANDING_LENS
  );
  useEffect(() => {
    setLens(getRememberedLandingLens(ws) ?? DEFAULT_LANDING_LENS);
  }, [ws]);
  function chooseLens(next: LandingLens): void {
    rememberLandingLens(ws, next);
    setLens(next);
  }
  // #773 invariant 5: focus moves ONLY on a transition the person caused. The
  // ref is armed by the two click handlers and nowhere else, and the effect
  // disarms it before acting — so a remembered view restored on mount or on a
  // workspace change, a StrictMode double effect, and a drill-in or crumb
  // navigation all find it null and move nothing.
  const pendingFocus = useRef<"open" | "close" | null>(null);
  const mapHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const mapOpenButtonRef = useRef<HTMLButtonElement | null>(null);
  function openWorkspaceMap(): void {
    pendingFocus.current = "open";
    chooseLens("map");
  }
  function closeWorkspaceMap(): void {
    pendingFocus.current = "close";
    chooseLens("folders");
  }
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null) return;
    pendingFocus.current = null;
    if (pending === "open") mapHeadingRef.current?.focus({ preventScroll: false });
    else mapOpenButtonRef.current?.focus();
  }, [lens]);
  const inboxItems = props.inboxItems;
  const inboxSources = props.inboxSources;
  const docActivity = useMemo(
    // BOTH inputs, and they mean different things — see doc-activity.ts's
    // header. With the sweep in hand `open` is the document's own open-thread
    // count, the same one the document header prints; `undefined` (a caller
    // that has no sweep) falls back to the viewer's items rather than
    // silently reporting zero.
    () => docActivityFromInbox(inboxItems ?? [], inboxSources),
    [inboxItems, inboxSources]
  );
  // Issue #469: "Waiting on others" — from the RAW sweep, the same rows the
  // partition above was built from, so the two sections cannot disagree about
  // a marker's state. No sweep or no principal ⇒ no rows ⇒ no section.
  const currentPrincipal = props.currentPrincipal ?? null;
  const othersItems = useMemo(
    () => partitionWaitingOnOthers(inboxSources ?? [], currentPrincipal),
    [inboxSources, currentPrincipal]
  );

  // A successful kind PATCH updates the workspace row before the root map is
  // re-read. Refresh once on that mismatch so kind-specific facts (a skill's
  // catalog and install facts) arrive without a page reload. This hook is
  // above every state-dependent early return to keep hook order stable.
  const kindFactsRefresh = useRef<string | null>(null);
  const reconciledRootMap = useRef<object | null>(null);
  const loadedRootFacts =
    state.status === "loaded" && state.ws === ws && state.scope === ""
      ? state.map.facts
      : undefined;
  const summaryKind = props.summary?.kind;
  useEffect(() => {
    if (summaryKind === undefined) {
      kindFactsRefresh.current = null;
      return;
    }
    if (loadedRootFacts === undefined) return;
    if (loadedRootFacts.kind === summaryKind) {
      kindFactsRefresh.current = null;
      return;
    }
    const next = `${ws}:${String(summaryKind)}`;
    if (kindFactsRefresh.current === next) return;
    kindFactsRefresh.current = next;
    void store.refresh();
  }, [loadedRootFacts, store, summaryKind, ws]);
  useEffect(() => {
    if (
      state.status !== "loaded" ||
      state.ws !== ws ||
      state.scope !== "" ||
      state.refreshing ||
      reconciledRootMap.current === state.map
    ) {
      return;
    }
    reconciledRootMap.current = state.map;
    props.onRootMapWarm?.(ws);
  }, [props.onRootMapWarm, state, ws]);

  const rootLabel = props.workspaceName ?? "Workspace";

  if (state.status === "unavailable" || state.status === "idle" || state.ws !== ws) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
        <p className="text-sm text-zinc-400">{SELECT_A_DOCUMENT_COPY}</p>
      </div>
    );
  }

  if (state.status === "loading") {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        className="flex flex-1 flex-col items-center justify-center px-6"
      >
        <p className="text-[13px] text-zinc-500">Reading the workspace map…</p>
      </div>
    );
  }

  if (state.status === "failed") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6">
        <ListErrorView failure={state.failure} onRetry={() => void store.retry()} />
      </div>
    );
  }

  const { map, scope } = state;
  const directory = map.directory;
  const crumbs = crumbsOf(scope);
  const heading = scope === "" ? rootLabel : lastSegment(scope);
  const docs: MapDoc[] = directory !== undefined ? directory.docs : map.document !== undefined ? [map.document] : [];
  const folders: MapDirectory[] = directory?.directories ?? [];
  const lead = directory?.description;
  const entryDoc = directory?.entryDoc;
  const agentGuides = directory?.agentGuides ?? [];
  const emptyWorkspace = map.docCount === 0;
  const emptyFolder = !emptyWorkspace && docs.length === 0 && folders.length === 0;

  async function saveSummary(doc: MapDoc, summary: string): Promise<boolean> {
    if (doc.contentHash === undefined) return false;
    const outcome = await store.contributeSummary(doc.path, doc.contentHash, summary);
    // Success and staleness both end the edit: on 412 the row was re-read and
    // the notice says why. A transport/envelope failure keeps the draft.
    return outcome.ok || outcome.kind === "stale" || outcome.kind === "dropped";
  }

  // ---- issue #257: kind and the kind-specific body -------------------------
  // The ROW is the authority on kind / looksLike (it is what the picker
  // filters on); the map's `facts` is enrichment and the ONLY source of the
  // skill catalog. Neither is required: with no row and no facts this is the
  // pre-#257 page.
  const facts = map.facts;
  const summary = props.summary;
  const atRoot = scope === "";
  const kind: WorkspaceKind | null = summary?.kind ?? facts?.kind ?? null;
  const looksLike = summary?.looksLike ?? facts?.looksLike;
  // Retyping is the OWNER'S (D5). A row that says nothing about access is
  // read as the caller's own.
  const canRetype = summary === undefined || summary.access !== "shared";
  const showHeader = atRoot && summary !== undefined;
  const request = props.request;
  const entryPath = atRoot ? entryPageOf(docs) : null;
  // ---- epic #406 Phase 2: the landing's own sections -----------------------
  const now = props.now ?? Date.now();
  // PRESENCE, not length, is the Phase 2 switch. `docsList` is empty for a
  // whole render after a workspace is selected (the listing GET is in flight)
  // and stays empty when that listing FAILS — so a length test would paint the
  // root's full document dump for a frame on every open, and leave it there
  // forever on a failure. A caller that passes the prop has opted into the new
  // root whatever the list currently says.
  const hasDocsList = props.docsList !== undefined;
  const docsList = props.docsList ?? [];
  const waitingPaths = (inboxItems ?? []).map((item) => item.docPath);
  // #766: exactly the documents "Waiting on you" renders — its own filter, not
  // the whole partition. A document whose only inbox row is a `replied` one is
  // NOT in that section, so it must stay in the list below it.
  const shownWaitingPaths = waitingItems(inboxItems ?? []).map((item) => item.docPath);
  // Two title sources, and they agree by construction: `DocListItem.title` is
  // present only when the host already held a MAP entry matching that file's
  // bytes, so the listing is a subset of the map. The listing is consulted
  // first because it is the narrower, freshness-checked claim; the map fills
  // in the documents the listing had no entry for; a basename is the honest
  // last resort. Neither is fetched for this — both are already on screen.
  const mapTitles = new Map(docs.map((doc) => [doc.path, doc.title] as const));
  const listTitles = new Map(
    docsList.flatMap((doc) => (doc.title === undefined ? [] : [[doc.path, doc.title] as const]))
  );
  const titleFor = (path: string): string =>
    listTitles.get(path) ?? mapTitles.get(path) ?? docDisplayTitle(null, path);
  // "353 documents · synced 2 minutes ago". The sync clause is omitted, never
  // rendered as "never": an absent `lastSyncedAt` means the host did not say,
  // and on a local-only workspace there is nothing to have synced.
  const docCountWord = `${map.docCount} ${map.docCount === 1 ? "document" : "documents"}`;
  const syncedAge = relativeTimeTitle(summary?.lastSyncedAt, now);
  const subLine = [
    docCountWord,
    ...(syncedAge === "" ? [] : [`synced ${syncedAge}`]),
    ...(state.refreshing ? ["refreshing…"] : []),
  ].join(" · ");
  const skillBody = atRoot && kind === "skill" && request !== undefined;
  // A `memory` kind is not offered on this server; such a workspace renders
  // the project landing (the generic body).
  const pageBody =
    atRoot && (kind === "dashboard" || kind === "prototype") && request !== undefined && entryPath !== null;
  const genericBody = !skillBody && !pageBody;
  // #773. The Workspace map view is offered exactly where the landing has
  // something to reveal: at the ROOT of a non-empty workspace whose shell handed
  // over a document listing, under the generic body. Without the listing the
  // page already IS the map rendering; a kind landing (Skill, a page)
  // draws its own body, which the view would not change; an empty workspace has
  // nothing to map. A remembered "map" outside those conditions renders the
  // landing and leaves the remembered value alone.
  const offerWorkspaceMap = atRoot && hasDocsList && genericBody && map.docCount > 0;
  const mapView = offerWorkspaceMap && lens === "map";
  const workspaceMapButton =
    offerWorkspaceMap && !mapView ? (
      <button
        ref={mapOpenButtonRef}
        type="button"
        data-dm-workspace-map-open
        onClick={openWorkspaceMap}
        className={SECONDARY_BUTTON}
      >
        Workspace map
      </button>
    ) : null;
  const knowledgeButton =
    atRoot && hasDocsList && genericBody && rootKnowledge !== undefined ? (
      <button
        type="button"
        data-dm-knowledge-lens
        onClick={() => setKnowledgeOpen((value) => !value)}
        className={SECONDARY_BUTTON}
      >
        {knowledgeOpen ? "Folders" : "Knowledge"}
      </button>
    ) : null;
  const exportButton =
    props.workspaceExport === undefined ? null : <WorkspaceExportButton control={props.workspaceExport} />;
  const newDocumentButton =
    props.onNewDocument === undefined ? null : (
      <button
        type="button"
        data-dm-landing-new-document
        onClick={props.onNewDocument}
        className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-[13px] font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
      >
        <PlusIcon className="h-3.5 w-3.5" />
        New document
      </button>
    );
  // The agent-guides line. On the generic Folders landing (root, listing) it
  // moves INTO the Workspace map view's section; everywhere else — a drill-in,
  // the listing-less root, a kind landing whose body offers no other path to
  // the guides — it stays at the top, as before. Rendered once, never twice.
  const agentGuidesLine =
    agentGuides.length > 0 ? (
      <p data-dm-map-agent-guides className="mt-2 text-[13px] leading-5 text-zinc-500">
        Guidance for assistants in this folder:{" "}
        {agentGuides.map((guide, i) => (
          <span key={guide}>
            {i > 0 ? ", " : ""}
            <button
              type="button"
              onClick={() => props.onOpenDoc(ws, guide)}
              className={`${LINK_BUTTON} text-[13px]`}
            >
              {lastSegment(guide)}
            </button>
          </span>
        ))}
        . Assistants read it before working here.
      </p>
    ) : null;
  const agentGuidesOnTop = !atRoot || !hasDocsList || !genericBody;
  const foldersSection =
    folders.length > 0 ? (
      <section aria-label="Folders" className={atRoot && !mapView ? "mt-6" : "mb-6"}>
        <h3 className="dm-section-label mb-1">Folders</h3>
        <ul className="m-0 list-none p-0">
          {folders.map((dir) => (
            <FolderRow key={dir.path} dir={dir} onOpen={() => void store.open(ws, dir.path)} />
          ))}
        </ul>
      </section>
    ) : null;
  // The Documents list is the DRILL-IN's job. At the root it was the 353-row
  // dump; inside a folder it is exactly the list the reader asked for by
  // walking in. A caller that hands over no listing at all — every pre-#406
  // host, and every test that mounts this view with the #257 props alone —
  // keeps the old root rather than losing the only way to reach a root-level
  // file.
  //
  // #773: the Workspace map view is the third way in — the reader asked for
  // the root's inventory, so they get exactly the list this section has always
  // drawn (summary line, editable SummaryField). It is `directory.docs`
  // UNFILTERED (invariant 4): the inventory equals what an agent's map lists,
  // so a waiting document appears here as well as in "Waiting on you" above.
  const documentsSection =
    (!atRoot || !hasDocsList || mapView) && docs.length > 0 ? (
      <section aria-label="Documents">
        <h3 className="dm-section-label mb-1">Documents</h3>
        <ul className="m-0 list-none p-0">
          {docs.map((doc) => (
            <DocRow
              key={doc.path}
              doc={doc}
              now={now}
              saving={state.savingPath === doc.path}
              principal={props.currentPrincipal}
              onOpen={() => props.onOpenDoc(ws, doc.path)}
              onSaveSummary={(summary) => saveSummary(doc, summary)}
            />
          ))}
        </ul>
      </section>
    ) : null;

  return (
    <div
      data-dm-workspace-map
      // #773: marks the Workspace map view — the whole page, Waiting included.
      data-dm-workspace-map-view={mapView ? "" : undefined}
      className={
        pageBody
          // Full-bleed is a DESKTOP layout (the frame and the data strip side
          // by side, both sized to the viewport). Below `lg` the two stack, so
          // the region has to scroll or the data strip is unreachable on a
          // short viewport; `lg:overflow-hidden` restores the no-scroll
          // full-bleed geometry once they are side by side.
          ? "dm-scroll flex min-h-0 flex-1 flex-col overflow-y-auto lg:overflow-hidden bg-zinc-100 px-6 pb-4"
          : "dm-scroll min-h-0 flex-1 overflow-y-auto bg-zinc-100 px-6 pb-10"
      }
    >
      <article className={pageBody ? "flex min-h-0 w-full flex-1 flex-col pt-6" : "mx-auto max-w-3xl pt-8"}>
        <nav aria-label="Map location" className="mb-1 flex flex-wrap items-center gap-1 text-[12px] text-zinc-500">
          {scope === "" ? (
            <span className="font-medium text-zinc-700">{rootLabel}</span>
          ) : (
            <button type="button" onClick={() => void store.open(ws, "")} className={LINK_BUTTON}>
              {rootLabel}
            </button>
          )}
          {crumbs.map((crumb, i) => (
            <span key={crumb.path} className="flex items-center gap-1">
              <span aria-hidden="true">›</span>
              {i === crumbs.length - 1 ? (
                <span className="font-medium text-zinc-700">{crumb.label}</span>
              ) : (
                <button type="button" onClick={() => void store.open(ws, crumb.path)} className={LINK_BUTTON}>
                  {crumb.label}
                </button>
              )}
            </span>
          ))}
        </nav>
        {showHeader ? (
          <WorkspaceLandingHeader
            ws={ws}
            workspaceName={heading}
            summary={summary}
            kind={kind}
            looksLike={looksLike}
            canRetype={canRetype}
            {...(props.onSetKind !== undefined ? { onSetKind: props.onSetKind } : {})}
            error={props.factsError ?? null}
            busy={props.factsBusy === true}
            /* #406 Phase 2: the count moves OUT of the trailing slot beside
               the title and into the sub line, with the sync age beside it.
               Left in both places it would print twice. */
            sub={subLine}
            trailing={null}
            /* #773: New document when the host passes it, then the Workspace
               map entry when the view is offered — the entry never depends on
               New document. Null only when none renders, so the action row
               does not paint an empty strip. */
            actions={
              newDocumentButton === null &&
              workspaceMapButton === null &&
              knowledgeButton === null &&
              exportButton === null ? null : (
                <>
                  {newDocumentButton}
                  {knowledgeButton}
                  {workspaceMapButton}
                  {exportButton}
                </>
              )
            }
          />
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="text-xl font-semibold text-zinc-900">{heading}</h2>
              <span className="shrink-0 text-[12px] tabular-nums text-zinc-500">
                {scope === "" || directory === undefined
                  ? `${map.docCount} ${map.docCount === 1 ? "document" : "documents"}`
                  : `${directory.docCount} of ${map.docCount} documents`}
                {state.refreshing ? " · refreshing…" : ""}
              </span>
              {/* #773: the same Workspace map entry as the full landing
                  header's action row. A workspace whose row the shell has not
                  loaded yet still gets it — the view is about the document
                  listing, which is on screen either way. */}
              {knowledgeButton}
              {workspaceMapButton}
            </div>
          </>
        )}
        {/* #406 Phase 2: the "workspace map: what each document is about…"
            explainer is gone. It described the page's implementation to a
            person who came here to find a document, and every visit paid for
            it — the sections below say what they are by being what they are. */}

        {lead !== undefined && lead !== "" ? (
          <p data-dm-map-lead className="mt-4 border-l-2 border-zinc-300 pl-3 text-[15px] leading-6 text-zinc-700">
            {lead}
            {entryDoc !== undefined ? (
              <>
                {" "}
                <button
                  type="button"
                  onClick={() => props.onOpenDoc(ws, entryDoc)}
                  className={`${LINK_BUTTON} text-[12px] text-zinc-500`}
                >
                  From {lastSegment(entryDoc)}
                </button>
              </>
            ) : null}
          </p>
        ) : null}

        {agentGuidesOnTop ? agentGuidesLine : null}

        {map.partial === true ? (
          <div
            role="status"
            aria-live="polite"
            data-dm-map-partial
            className="mt-4 flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900"
          >
            <p>
              Some documents haven&apos;t been read yet, so this map may be missing entries or showing older ones. It fills in shortly.
            </p>
            <button
              type="button"
              onClick={() => void store.refresh()}
              className="shrink-0 text-xs font-medium text-amber-800 hover:text-amber-900"
            >
              Refresh
            </button>
          </div>
        ) : null}

        {skillBody && request !== undefined ? (
          <div className="mt-6">
            <SkillLanding
              ws={ws}
              workspaceName={heading}
              skill={facts?.skill}
              docs={docs}
              request={request}
              onOpenDoc={(path) => props.onOpenDoc(ws, path)}
              skillInstall={facts?.skillInstall}
              installGate={summary?.skillInstallGate ?? undefined}
              onSetInstallGate={canRetype ? props.onSetSkillInstallGate : undefined}
            />
          </div>
        ) : pageBody && request !== undefined && entryPath !== null ? (
          <div className="mt-4 flex min-h-0 flex-1 flex-col">
            <PageLanding
              ws={ws}
              kind={kind === "prototype" ? "prototype" : "dashboard"}
              entryPath={entryPath}
              docs={docs}
              request={request}
              onOpenDoc={(path) => props.onOpenDoc(ws, path)}
            />
          </div>
        ) : (
        <div className="mt-6">
          {state.notice !== null ? (
            <NoticeLine notice={state.notice} onDismiss={() => store.dismissNotice()} />
          ) : null}

          {emptyWorkspace ? (
            <div role="status" className="py-10 text-center">
              <h3 className="text-sm font-semibold text-zinc-700">No documents yet</h3>
              <p className="mt-2 text-[13px] text-zinc-500">
                The map fills in as documents are added — by you, with another tool, or by an AI assistant.
              </p>
            </div>
          ) : emptyFolder ? (
            <p role="status" className="py-10 text-center text-[13px] text-zinc-500">
              Nothing in this folder yet.
            </p>
          ) : (
            <>
              {/* #406 Phase 2, ROOT ONLY. "Waiting on you" comes first because
                  it is the only thing on this page that is addressed to the
                  reader, and "Recently edited" replaces the full document list
                  — five rows carrying edit age and outstanding state, not 353
                  rows carrying byte sizes. Both self-hide at zero, and the
                  folder drill-in below is untouched: that IS the full list. */}
              {/* #773 invariant 3: both addressed-to-the-reader sections
                  render in BOTH root views — the Folders landing and the
                  Workspace map view — from the same props, never
                  re-partitioned. The person's own queue stays first wherever
                  they are reading. */}
              {atRoot ? (
                <WaitingSection
                  items={inboxItems ?? []}
                  {...(props.waitingRows === undefined ? {} : { rows: props.waitingRows })}
                  titleFor={titleFor}
                  now={now}
                  onOpen={(item) => props.onOpenWaitingItem?.(item)}
                />
              ) : null}
              {/* Issue #469: directly under "Waiting on you", under the same
                  root rule, and self-hiding at zero like it. */}
              {atRoot ? (
                <WaitingOnOthersSection
                  items={othersItems}
                  titleFor={titleFor}
                  now={now}
                  onOpen={(item) => props.onOpenWaitingItem?.(item)}
                  solo={props.soloWorkspace === true}
                />
              ) : null}
              {/* #1167: "Updates" directly under "Waiting on others", under
                  the same root rule, self-hiding at zero. News, not asks: it
                  counts its own rows and nothing else. */}
              {atRoot ? (
                <UpdatesSection
                  items={props.updates ?? []}
                  titleFor={titleFor}
                  now={now}
                  onOpen={(item) => props.onOpenWaitingItem?.(item)}
                />
              ) : null}
              {/* #773: the Workspace map view's Documents list replaces this
                  as the inventory, so it renders on the landing only. */}
              {atRoot && hasDocsList && !mapView && !knowledgeOpen ? (
                <RecentDocsSection
                  key={ws}
                  docs={docsList}
                  docsLoading={props.docsListLoading === true}
                  waitingPaths={waitingPaths}
                  shownAbove={shownWaitingPaths}
                  activity={docActivity}
                  now={now}
                  onOpen={(path) => props.onOpenDoc(ws, path)}
                />
              ) : null}
              {atRoot && hasDocsList && !mapView && knowledgeOpen && rootKnowledge !== undefined ? (
                <KnowledgeInventory
                  workspaceKey={ws}
                  hint={rootKnowledge}
                  docs={docsList}
                  {...(props.knowledgeNow === undefined ? {} : { now: props.knowledgeNow })}
                  excludePaths={new Set([
                    ...shownWaitingPaths,
                    ...othersItems.map((item) => item.docPath),
                  ])}
                  titleFor={titleFor}
                  detailFor={(doc) => docStateLine(docActivity.get(doc.path), doc.modifiedAt, now)}
                  onOpen={(path) => props.onOpenDoc(ws, path)}
                />
              ) : null}
              {mapView ? (
                <section aria-labelledby="dm-workspace-map-heading" className="mt-6">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2
                      id="dm-workspace-map-heading"
                      ref={mapHeadingRef}
                      tabIndex={-1}
                      className="text-lg font-semibold text-zinc-900 focus:outline-none"
                    >
                      Workspace map
                    </h2>
                    <button
                      type="button"
                      data-dm-workspace-map-close
                      onClick={closeWorkspaceMap}
                      className={SECONDARY_BUTTON}
                    >
                      Close map
                    </button>
                  </div>
                  <p className="mt-1 text-[13px] text-zinc-500">
                    What an assistant sees at the top level of this workspace: each document&apos;s title, summary and size, and each folder&apos;s description.
                  </p>
                  {agentGuidesLine}
                  <div className="mt-4">
                    {foldersSection}
                    {documentsSection}
                  </div>
                </section>
              ) : knowledgeOpen && atRoot ? null : (
                <>
                  {foldersSection}
                  {documentsSection}
                </>
              )}
            </>
          )}
        </div>
        )}
      </article>
    </div>
  );
}
