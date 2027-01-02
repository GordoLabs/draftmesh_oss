// Cmd/Ctrl-K command palette (SEARCH Phase B + Phase C semantic; epic #406
// turned it into the app's keyboard door).
//
// Search sections, over ONE flat keyboard selection:
//
//   "Files"        — client-side fuzzy path matches, computed synchronously by
//                    search-store from the already-drained doc list. Instant,
//                    zero network. NO offset (name mode never reads content),
//                    so activating one opens the document at the top.
//   "Text matches" — the 200ms-debounced POST /v1/workspaces/{ws}/search with
//                    mode:"text". These carry `offset` + `snippet`; activating
//                    one opens the document AND reveals that offset.
//   "Related"      — the 500ms-debounced mode:"semantic" POST: passages that
//                    mean the same thing without sharing the words. Also carry
//                    `offset` + `snippet`, so they activate identically.
//
// The sections never gate each other: a failed text search shows a quiet inline
// retry NEXT TO the name hits, never instead of them. That asymmetry is the
// whole point of ranking names locally — the palette stays useful when the
// content search is loading, disabled, or broken.
//
// "Related" is quieter still. Semantic search is a bonus lane on top of two
// that already answered, and a host may simply have no embedding model, so
// EVERY failure renders as the section being ABSENT — no message, no retry
// button, nothing for the user to do. See SearchSemanticState.
//
// One exception to that silence, and it lives in the Text matches section, not
// in Related: when the host itself answers that semantic search is not
// available — the same answer its MCP door gives an agent, whether because
// nothing is wired (the engine's 400) or because it cannot embed right now
// (the 501 a shipped host answers) — an empty text result says so too. "No
// text matches." alone would tell the user they have nothing, on a machine
// whose own door just told their agent the truth (issue #287).
//
// A path can appear in ALL THREE sections. Deliberately not de-duplicated: the
// rows do different things (open at top vs. reveal a match), so collapsing them
// would silently drop the reveal the user was aiming for. The section headings
// are what disambiguates them.
//
// ---------------------------------------------------------------------------
// Epic #406: the palette is now also where the chrome's demoted verbs land.
//
// The caller supplies `sections` — ordered, headed groups of `PaletteRow`s it
// has ALREADY gated. Nothing here decides whether a verb is allowed: a row
// that reaches this component is one the viewer may run, because a palette
// full of disabled explanations is exactly the clutter the phase removes. The
// palette owns only three rules about them:
//
//   - a row is filtered out unless the query is a substring of its label
//     (`exactMatchOnly` tightens that to an exact match — the Sign out rule);
//   - a `quiet` section is held back until the in-workspace sections have
//     answered, or the query is specific enough to have meant it;
//   - the DEFAULT selection never lands on a `destructive` row. Cmd-K + Enter
//     ending the session is the bug this phase exists to fix; arrow keys may
//     still reach the row, because refusing to select it at all would be a
//     control that cannot be used from the keyboard.
//
// An EMPTY query shows neither files nor verbs: it shows what is waiting on
// the viewer and where they just were (`waiting` / `recents`), which is the
// board's opening screen.
//
// a11y: the search input keeps DOM focus for the whole interaction and drives
// the list through role="listbox"/"option" + aria-activedescendant (the
// mention-textarea.tsx pattern). Arrow keys move a flat index ACROSS every
// section; focus itself never leaves the input, which is also what keeps the
// dialog's focus trap simple. Rendered inline — this repo uses no portals.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { DocListItem, SearchHit } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { Telemetry } from "../connection/telemetry";
import {
  createSearchStore,
  type SearchSemanticState,
  type SearchTextState,
} from "../workspaces/search-store";
import { useSearch } from "../workspaces/use-search";
import type { ListFailure } from "../workspaces/list-failure";
import { snippetPlainText } from "../inbox/snippet-text";

/**
 * Issue #468: the text a Text/Semantic match row shows under its path.
 *
 * The server's snippet is a RAW slice of the document (whitespace collapsed,
 * marker bytes already removed by `buildSnippet`), so a Markdown hit arrived as
 * `**Retention** — see [the policy](policy.md)`. For a Markdown document it goes
 * through the same display projection the phone cards use (`snippetPlainText`:
 * the shared `strip-markers` display rule, then block prefixes and inline
 * delimiters off, links collapsed to their labels) — reused, never a second
 * strip. Other document kinds (HTML, extracted office text) are not Markdown,
 * and deleting their `*` or backticks would change what they say, so they are
 * shown as sent. DISPLAY ONLY: activation still hands the untouched hit (and
 * its raw `offset`) to the caller.
 */
export function paletteSnippetText(hit: SearchHit): string | null {
  const raw = hit.snippet;
  if (raw === undefined) return null;
  if (!/\.(md|markdown)$/i.test(hit.path)) {
    const plain = raw.trim();
    return plain === "" ? null : plain;
  }
  // `buildSnippet` has already collapsed the window's newlines to spaces, so a
  // heading that started a LINE mid-window (`…lifecycle.png) ## Retries`) now
  // sits mid-string, where `snippetPlainText`'s line-prefix rule cannot see it.
  // A bare run of 1–6 `#` standing as its own word is that heading's prefix —
  // `#hashtag` and `C#` are not bare runs and are left alone.
  const text = snippetPlainText(raw)
    .replace(/(^|\s)#{1,6}(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text === "" ? null : text;
}

/** Same selector share-panel.tsx's focus trap uses — kept byte-identical. */
const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** One row in the flat keyboard-navigable list. */
export interface PaletteEntry {
  /** Which section the row is rendered in — and whether it can reveal. */
  kind: "name" | "text" | "semantic";
  hit: SearchHit;
}

/**
 * Flatten all three SEARCH sections into the ordered list the arrow keys walk.
 *
 * Exported and pure so the ordering the keyboard uses and the ordering the
 * sections render from cannot drift: each section renders a SLICE of this
 * array, never its own independently-built list. In particular the Related
 * section must NOT be rendered from `semanticState.hits` directly — that is
 * exactly how the flat nav index and the painted rows come apart.
 */
export function buildPaletteEntries(
  nameHits: readonly SearchHit[],
  textState: SearchTextState,
  semanticState: SearchSemanticState = { status: "idle" }
): PaletteEntry[] {
  const entries: PaletteEntry[] = nameHits.map((hit) => ({ kind: "name" as const, hit }));
  if (textState.status === "loaded") {
    for (const hit of textState.hits) entries.push({ kind: "text", hit });
  }
  if (semanticState.status === "loaded") {
    for (const hit of semanticState.hits) entries.push({ kind: "semantic", hit });
  }
  return entries;
}

/** The small glyph vocabulary the rows draw from. 16px, stroke 1.5 — the
 *  boards' icon spec. Local to this file on purpose: `icons.tsx` carries the
 *  app's shared set and none of these belong to another surface yet. */
export type PaletteIconName =
  | "doc"
  | "check"
  | "history"
  | "refresh"
  | "users"
  | "card"
  | "signout"
  | "folder"
  | "comment"
  | "code"
  | "download"
  | "link"
  | "robot"
  | "home"
  | "switch";

const ICON_PATHS: Record<PaletteIconName, JSX.Element> = {
  doc: (
    <>
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </>
  ),
  check: <path d="m3 8.5 3.2 3.2L13 5" strokeLinecap="round" strokeLinejoin="round" />,
  history: (
    <>
      <path d="M8 4v4l2.5 1.5" strokeLinecap="round" />
      <path d="M2.8 8a5.2 5.2 0 1 0 1.6-3.7" strokeLinecap="round" />
      <path d="M2.5 3v2.4h2.4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  refresh: (
    <>
      <path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7" strokeLinecap="round" />
      <path d="M13.5 3v2.4h-2.4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  users: (
    <>
      <circle cx="6" cy="6" r="2.2" />
      <path d="M2.5 13a3.5 3.5 0 0 1 7 0" strokeLinecap="round" />
      <path d="M10.5 4.2a2.2 2.2 0 0 1 0 4M11.5 13a3.5 3.5 0 0 0-1-2.5" strokeLinecap="round" />
    </>
  ),
  card: (
    <>
      <rect x="2" y="4" width="12" height="8" rx="1.5" />
      <path d="M2 7h12" />
    </>
  ),
  signout: (
    <>
      <path d="M10 3.5H4v9h6" strokeLinecap="round" />
      <path d="M8 8h6m0 0-2-2m2 2-2 2" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  folder: (
    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.2l1.3 1.6h5.5A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z" />
  ),
  comment: <path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" strokeLinejoin="round" />,
  code: (
    <path d="m6 5-3 3 3 3m4-6 3 3-3 3" strokeLinecap="round" strokeLinejoin="round" />
  ),
  download: (
    <>
      <path d="M8 3v7m0 0L5.5 7.5M8 10l2.5-2.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 12.5h10" strokeLinecap="round" />
    </>
  ),
  link: (
    <>
      <path d="M7 9.5 9.5 7" strokeLinecap="round" />
      <path d="M6.5 11 5 12.5a2.5 2.5 0 0 1-3.5-3.5L3 7.5" strokeLinecap="round" />
      <path d="M9.5 5 11 3.5A2.5 2.5 0 0 1 14.5 7L13 8.5" strokeLinecap="round" />
    </>
  ),
  robot: (
    <>
      <rect x="3" y="5.5" width="10" height="7" rx="1.5" />
      <path d="M8 3v2.5" strokeLinecap="round" />
      <path d="M6 8.5v1M10 8.5v1" strokeLinecap="round" />
    </>
  ),
  home: (
    <path d="M2.5 7.5 8 3l5.5 4.5V13H2.5z" strokeLinejoin="round" />
  ),
  switch: (
    <>
      <path d="M2.5 5.5h9m0 0L9.5 3.5m2 2-2 2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13.5 10.5h-9m0 0 2-2m-2 2 2 2" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
};

function PaletteIcon(props: { name: PaletteIconName }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="h-4 w-4 shrink-0 text-zinc-500"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      {ICON_PATHS[props.name]}
    </svg>
  );
}

/** One caller-supplied verb. Already gated: if it is here, it can be run. */
export interface PaletteRow {
  id: string;
  label: string;
  /** The quieter second line — a path, a verb phrase, a document title. */
  detail?: string;
  /** Right-aligned meta: a relative time, a count. */
  right?: string;
  /** Pre-formatted key hint (`formatShortcut` output), printed on the right. */
  shortcut?: string;
  icon?: PaletteIconName;
  /**
   * Initials chip in the icon's slot — the "Waiting on you" lane, where the
   * row is about a PERSON and the boards draw their avatar. Wins over `icon`
   * when both are given; a row is one thing or the other.
   */
  avatar?: string;
  /**
   * Ends a session or destroys something. Never holds the DEFAULT selection —
   * the whole point of demoting Sign out — though arrow keys still reach it.
   */
  destructive?: boolean;
  /** Surfaces only when the trimmed query EQUALS the label, case-insensitively. */
  exactMatchOnly?: boolean;
  onActivate: () => void;
}

export interface PaletteSection {
  id: string;
  heading: string;
  /**
   * Held back until the in-workspace sections have answered, or the query is
   * at least two characters. The "Other workspaces" lane: useful, but never
   * the first thing a two-letter query should be about.
   */
  quiet?: boolean;
  rows: readonly PaletteRow[];
}

/** A slot in the ONE flat list the keyboard walks. */
type PaletteSlot =
  | { kind: "entry"; entry: PaletteEntry }
  | { kind: "row"; row: PaletteRow };

/** A rendered group: a heading plus a contiguous SLICE of the flat list. */
interface RenderBlock {
  id: string;
  heading: string;
  start: number;
  rows: readonly PaletteRow[];
}

/** Split a workspace-relative path into its directory prefix and basename. */
function splitPath(path: string): { dir: string; base: string } {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? { dir: "", base: path } : { dir: path.slice(0, cut + 1), base: path.slice(cut + 1) };
}

/** Human copy for a failed text search — mirrors ListErrorView's vocabulary. */
function textFailureMessage(failure: ListFailure): string {
  switch (failure.kind) {
    case "envelope":
      // The contracts-supplied message, never re-derived.
      return failure.envelope.message;
    case "malformed-response":
      return "DraftMesh returned an unexpected response.";
    case "truncated":
      return "Some results couldn't be loaded.";
    default:
      return "Can't reach DraftMesh right now.";
  }
}

/**
 * Does this row survive the query?
 *
 * `exactMatchOnly` is the Sign out rule, and it is checked FIRST so that an
 * empty query — which is a substring of everything — cannot surface it.
 */
export function rowMatchesQuery(row: PaletteRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (row.exactMatchOnly === true) return needle !== "" && needle === row.label.trim().toLowerCase();
  return row.label.toLowerCase().includes(needle);
}

export interface CommandPaletteProps {
  /** What the search field starts with. */
  initialQuery?: string;
  /**
   * Legacy flat command list. Kept for callers that have not moved to
   * `sections`; rendered as a trailing "Other" group, and never destructive.
   */
  commands?: readonly { id: string; label: string; onActivate: () => void }[];
  /** Ordered, headed, already-gated groups of verbs (epic #406). */
  sections?: readonly PaletteSection[];
  /** Empty-query lane: what is waiting on the viewer. Capped at 4. */
  waiting?: readonly PaletteRow[];
  /** Empty-query lane: where the viewer just was. Capped at 5. */
  recents?: readonly PaletteRow[];
  /**
   * The workspace being searched. Null when no workspace is selected — the
   * palette still opens (Cmd-K should never feel broken) but says what it needs
   * instead of searching nothing. It is a fully working modal in that state:
   * focus enters, Tab is trapped, and Escape closes (see the input's readOnly
   * comment) — the only thing missing is anything to search.
   */
  ws: string | null;
  /**
   * The caller's already-drained document list for `ws`. Passed straight
   * through to the store on every change: docs-store keeps draining pages while
   * the palette is open, and each committed page must reach the name ranking.
   */
  docs: readonly DocListItem[];
  /**
   * The doc list is still draining (first page in flight, or more pages to
   * come). An empty `docs` is NOT the same as "this workspace has no matching
   * files" while this is true — saying "no matching file names" during the
   * drain is the name-half version of the idle-vs-empty lie the text half is
   * careful about.
   */
  docsLoading?: boolean;
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** A row was chosen (Enter or click). The shell owns navigation + reveal. */
  onActivate: (hit: SearchHit) => void;
  onClose: () => void;
}

/** Board caps for the two empty-query lanes. Issue #883 (AC 13) raised the
 *  recents cap from 5 to 8. */
const WAITING_MAX = 4;
export const RECENTS_MAX = 8;

export function CommandPalette(props: CommandPaletteProps): JSX.Element {
  const { ws, docs, docsLoading = false, request, telemetry, onActivate, onClose } = props;

  // One store per mount. The palette is mounted only while open, so unmount is
  // the close: the cleanup below reset()s, which aborts BOTH in-flight requests
  // AND drops their abort timers — the text lane's 10s one and the semantic
  // lane's 60s one, either of which would otherwise fire into a component that
  // no longer exists.
  const store = useMemo(
    () => createSearchStore(telemetry === undefined ? { request } : { request, telemetry }),
    [request, telemetry]
  );
  const state = useSearch(store);

  const [query, setQuery] = useState(props.initialQuery ?? "");
  /**
   * The user's own selection, or null for "they haven't moved it".
   *
   * The null state is what makes the destructive-row rule expressible: the
   * DEFAULT is recomputed from the current rows every render (so it can skip a
   * destructive row, and so a late-landing text result cannot leave the
   * highlight pointing at nothing), while a selection the user actually made
   * is honoured verbatim — including onto a destructive row they arrowed to.
   */
  const [selected, setSelected] = useState<number | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  // Read by the retry handler, which needs the CURRENT doc list without being
  // a dependency of anything.
  const docsRef = useRef<readonly DocListItem[]>(docs);
  docsRef.current = docs;
  // #770: path → title for the Files lane, from the listing already in hand.
  const docTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const doc of docs) {
      const title = doc.title?.trim();
      if (title !== undefined && title !== "") titles.set(doc.path, title);
    }
    return titles;
  }, [docs]);

  // -------------------------------------------------------------------------
  // Drive the store.
  //
  // Keyed on `docs` as well as `query` on purpose: docs-store commits a new
  // array per drained page, and every one of them must reach nameHits. The
  // store's re-entry guard makes the repeat calls cheap and — critically —
  // leaves the debounce timer alone, so a long drain cannot starve the text
  // search. Do NOT narrow these deps to [query].
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (ws === null) return;
    store.setQuery(ws, query, docs);
  }, [store, ws, query, docs]);

  useEffect(() => {
    return () => {
      store.reset();
    };
  }, [store]);

  // -------------------------------------------------------------------------
  // Focus management: the input takes focus on open, and the element that was
  // focused before the palette opened gets it back on close (share-panel.tsx).
  // -------------------------------------------------------------------------
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(id);
      previousFocusRef.current?.focus();
    };
  }, []);

  // Results the keyboard walks. `state.ws` (not the `ws` prop) gates rendering:
  // results computed for a workspace the user just left must never paint.
  const stale = state.ws !== null && state.ws !== ws;
  const entries = useMemo(
    () => (stale ? [] : buildPaletteEntries(state.nameHits, state.textState, state.semanticState)),
    [stale, state.nameHits, state.textState, state.semanticState]
  );
  const nameCount = stale ? 0 : state.nameHits.length;
  const textState: SearchTextState = stale ? { status: "idle" } : state.textState;
  const semanticState: SearchSemanticState = stale ? { status: "idle" } : state.semanticState;
  const textCount = textState.status === "loaded" ? textState.hits.length : 0;

  const trimmedQuery = query.trim();
  const emptyQuery = trimmedQuery === "";

  const legacyCommands = useMemo(
    () =>
      (props.commands ?? []).filter((command) =>
        command.label.toLowerCase().includes(trimmedQuery.toLowerCase())
      ),
    [props.commands, trimmedQuery]
  );

  // -------------------------------------------------------------------------
  // ONE flat list, built in VISUAL order, and the blocks that render slices of
  // it. Assembling both in the same pass is what keeps `aria-activedescendant`
  // and the painted highlight from drifting — the hazard buildPaletteEntries'
  // docblock names, now that there are caller sections above and below the
  // search ones.
  // -------------------------------------------------------------------------
  const { slots, waitingBlock, recentsBlock, sectionBlocks, otherBlock, entryBase } = useMemo(() => {
    const built: PaletteSlot[] = [];
    const pushRows = (id: string, heading: string, rows: readonly PaletteRow[]): RenderBlock => {
      const start = built.length;
      for (const row of rows) built.push({ kind: "row", row });
      return { id, heading, start, rows };
    };

    // 1. The empty-query lanes, above everything (the board's opening screen).
    const waitingRows = emptyQuery ? (props.waiting ?? []).slice(0, WAITING_MAX) : [];
    const recentRows = emptyQuery ? (props.recents ?? []).slice(0, RECENTS_MAX) : [];
    const waitingB = waitingRows.length > 0 ? pushRows("waiting", "Waiting on you", waitingRows) : null;
    const recentsB =
      recentRows.length > 0 ? pushRows("recents", "Recent documents", recentRows) : null;

    // 2. The search entries — Files, Text matches, Related, in that order.
    const base = built.length;
    for (const entry of entries) built.push({ kind: "entry", entry });

    // 3. The caller's gated verbs. Absent on an empty query: an unfiltered
    //    dump of every verb in the app is not an opening screen.
    const blocks: RenderBlock[] = [];
    if (!emptyQuery) {
      let inWorkspaceRows = entries.length;
      for (const section of props.sections ?? []) {
        const rows = section.rows.filter((row) => rowMatchesQuery(row, query));
        if (rows.length === 0) continue;
        if (section.quiet === true && inWorkspaceRows === 0 && trimmedQuery.length < 2) continue;
        blocks.push(pushRows(section.id, section.heading, rows));
        if (section.quiet !== true) inWorkspaceRows += rows.length;
      }
    }

    // 4. Legacy flat commands, last.
    const other =
      legacyCommands.length > 0
        ? pushRows(
            "other",
            "Commands",
            legacyCommands.map((command) => ({
              id: command.id,
              label: command.label,
              onActivate: command.onActivate,
            }))
          )
        : null;

    return {
      slots: built,
      waitingBlock: waitingB,
      recentsBlock: recentsB,
      sectionBlocks: blocks,
      otherBlock: other,
      entryBase: base,
    };
  }, [emptyQuery, entries, legacyCommands, props.recents, props.sections, props.waiting, query, trimmedQuery]);

  const total = slots.length;

  /**
   * Where the highlight sits when the user hasn't moved it: the first row that
   * is not destructive. -1 — meaning nothing is selected and Enter does
   * nothing — when EVERY row is destructive, which is the "Sign out" query.
   */
  const defaultIndex = useMemo(() => {
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i]!;
      if (slot.kind === "entry" || slot.row.destructive !== true) return i;
    }
    return -1;
  }, [slots]);

  // Clamp rather than reset-on-change: the text half lands ~200ms after the
  // name half, and snapping the selection back to 0 when it does would move
  // the highlight out from under a user who had already arrowed down.
  const activeIndex =
    total === 0 ? -1 : selected === null ? defaultIndex : Math.min(Math.max(selected, 0), total - 1);
  const activeSlot = activeIndex >= 0 ? (slots[activeIndex] ?? null) : null;

  const retry = useCallback(() => {
    if (ws === null) return;
    // reset() clears the store's re-entry guard, so the immediately following
    // setQuery with the SAME query really does search again. Both calls happen
    // inside one event handler, so React commits a single render — the name
    // hits never flash empty.
    store.reset();
    store.setQuery(ws, query, docsRef.current);
  }, [store, ws, query]);

  const activateSlot = useCallback(
    (slot: PaletteSlot) => {
      if (slot.kind === "entry") onActivate(slot.entry.hit);
      else slot.row.onActivate();
    },
    [onActivate]
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (total > 0) setSelected((i) => Math.min((i ?? defaultIndex) + 1, total - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (total > 0) setSelected((i) => Math.max((i ?? defaultIndex) - 1, 0));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (activeSlot !== null) activateSlot(activeSlot);
        return;
      }
      if (e.key !== "Tab") return;
      // Focus trap. The input is normally the only focusable thing in here; the
      // retry button and the rows' click targets can join it, so the generic
      // first/last wrap is kept rather than a special case.
      const dialog = dialogRef.current;
      if (dialog === null) return;
      // Identical selector + no visibility filter, matching share-panel.tsx's
      // getFocusable — a divergence here would be a second, differently-buggy
      // focus trap in the same app.
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [activateSlot, activeSlot, defaultIndex, total, onClose]
  );

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) onClose();
  }

  const optionId = (index: number): string => `dm-palette-opt-${index}`;

  function renderRow(entry: PaletteEntry, index: number): JSX.Element {
    const { dir, base } = splitPath(entry.hit.path);
    const isActive = index === activeIndex;
    const snippet = paletteSnippetText(entry.hit);
    // #770: a name hit can be found by its title, so the title is printed under
    // the path — otherwise a row matched on a title word shows no sign of it.
    // Omitted when the title merely repeats the file name.
    const knownTitle = entry.kind === "name" ? docTitles.get(entry.hit.path) : undefined;
    const nameTitle = knownTitle !== undefined && knownTitle !== base ? knownTitle : null;
    return (
      <li
        key={`${entry.kind}:${entry.hit.path}`}
        id={optionId(index)}
        role="option"
        aria-selected={isActive}
        data-dm-palette-row={entry.kind}
        onMouseDown={(e) => {
          // Keep the input focused: a row is activated, not focused.
          e.preventDefault();
          setSelected(index);
          onActivate(entry.hit);
        }}
        className={
          "cursor-pointer px-4 py-2 text-sm" + (isActive ? " bg-blue-50" : " hover:bg-zinc-50")
        }
      >
        <span className="block truncate text-zinc-500">
          {dir}
          <span className="font-medium text-zinc-900">{base}</span>
        </span>
        {snippet !== null ? (
          <span className="mt-0.5 block truncate text-xs text-zinc-500">{snippet}</span>
        ) : nameTitle !== null ? (
          <span className="mt-0.5 block truncate text-xs text-zinc-500" data-dm-palette-title="">
            {nameTitle}
          </span>
        ) : null}
      </li>
    );
  }

  /** A caller-supplied verb row (the boards' `.prow`: 36px, icon, title,
   *  quiet detail, right-aligned meta). */
  function renderCommandRow(row: PaletteRow, index: number): JSX.Element {
    const isActive = index === activeIndex;
    const meta = row.shortcut ?? row.right;
    return (
      <li
        key={row.id}
        id={optionId(index)}
        role="option"
        aria-selected={isActive}
        data-dm-palette-row="command"
        data-dm-palette-destructive={row.destructive === true ? "true" : undefined}
        onMouseDown={(e) => {
          e.preventDefault();
          setSelected(index);
          row.onActivate();
        }}
        className={
          "flex min-h-9 cursor-pointer items-center gap-2.5 px-4 py-1.5 text-[13px]" +
          (isActive ? " bg-blue-50" : " hover:bg-zinc-50")
        }
      >
        {row.avatar !== undefined ? (
          <span
            aria-hidden="true"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-[10px] font-semibold text-zinc-600"
          >
            {row.avatar}
          </span>
        ) : row.icon === undefined ? null : (
          <PaletteIcon name={row.icon} />
        )}
        {/* #770: a document title can be long, so the label truncates rather
            than pushing the detail and the meta off the row. */}
        <span
          className={
            "min-w-0 max-w-[65%] truncate font-medium" + (isActive ? " text-blue-800" : " text-zinc-900")
          }
        >
          {row.label}
        </span>
        {row.detail === undefined ? null : (
          // The full detail stays reachable on hover when the row cuts it short.
          <span className="min-w-0 flex-1 truncate text-xs text-zinc-500" title={row.detail}>
            {row.detail}
          </span>
        )}
        {meta === undefined ? null : (
          <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-zinc-500">{meta}</span>
        )}
      </li>
    );
  }

  function renderBlock(block: RenderBlock): JSX.Element {
    return (
      <section key={block.id} className="border-t border-zinc-100" aria-label={block.heading}>
        <h2 className="dm-section-label px-4 pt-3 pb-1">
          {block.heading}
        </h2>
        <ul role="listbox" aria-label={block.heading} className="pb-1">
          {block.rows.map((row, i) => renderCommandRow(row, block.start + i))}
        </ul>
      </section>
    );
  }

  // Every search section is a SLICE of the one flat array the keyboard walks.
  const nameEntries = entries.slice(0, nameCount);
  const textEntries = entries.slice(nameCount, nameCount + textCount);
  const semanticEntries = entries.slice(nameCount + textCount);

  // "No results" belongs ONLY to a completed search. textState "idle" means no
  // search was attempted (query under 2 characters, or nothing typed) — it is
  // not an empty result, and rendering "No results" there would be a lie.
  const showTextSection =
    ws !== null && (textState.status !== "idle" || textEntries.length > 0);

  // Related is shown while a semantic search is running, while the workspace's
  // index is still being built, or once it has produced something.
  // "unavailable" and "idle" both render as the section being gone: there is no
  // message to show and nothing to retry (see SearchSemanticState). A
  // loaded-but-empty semantic search is also silent — "no related passages" is
  // noise next to two sections that already answered.
  //
  // "indexing" is the deliberate exception to that silence. It looks identical
  // to loaded-and-empty on screen unless we say otherwise, and the user reading
  // that silence concludes the feature is broken — which is exactly what got
  // reported before the cold build was moved off the query path.
  const showSemanticSection =
    ws !== null &&
    (semanticState.status === "loading" ||
      semanticState.status === "indexing" ||
      semanticEntries.length > 0);

  // The Files section's own empty state is the "type something" prompt. On an
  // opening screen that already HAS something to show (waiting / recents) that
  // prompt is noise, so the whole section stands down.
  const showFilesSection =
    !(emptyQuery && (waitingBlock !== null || recentsBlock !== null));

  return (
    <div
      role="presentation"
      data-dm-command-palette-backdrop
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4 pt-[10vh]"
      onClick={handleBackdropClick}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search this workspace"
        data-dm-command-palette
        className="flex w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl"
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex h-12 items-center gap-2.5 border-b border-zinc-200 px-4">
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="h-4 w-4 shrink-0 text-zinc-400"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3 3" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={total > 0}
            aria-controls="dm-palette-results"
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            // Names all THREE search sections: a Related row need not contain a
            // word the user typed, so a screen-reader user arriving at one has
            // no announced explanation for it unless the combobox says the
            // search covers related passages. Deliberately NOT the dialog's own
            // "Search this workspace" — a duplicate accessible name would make
            // role+name queries ambiguous.
            aria-label="Search file names, text, and related passages in this workspace"
            placeholder={ws === null ? "Select a workspace to search" : "Search or jump to…"}
            // readOnly, NOT disabled: with no workspace there is nothing to
            // search, but a `disabled` input is unfocusable, and it is the only
            // focusable thing in this dialog. Disabling it would take the
            // anchor out from under all three of the modal's keyboard
            // behaviours at once — the mount effect's focus() would no-op,
            // FOCUSABLE_SELECTORS (which excludes input[disabled]) would match
            // nothing so Tab would walk into the page behind an
            // aria-modal dialog, and Escape — a React onKeyDown on the dialog
            // div — would never see a keydown, because focus never entered.
            // readOnly keeps the input focusable and untypable, so the trap,
            // focus entry, and the footer's "esc close" all stay honest.
            readOnly={ws === null}
            aria-disabled={ws === null}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // Back to "the user hasn't chosen" — which re-applies the
              // skip-destructive default against the NEW rows.
              setSelected(null);
            }}
            className="w-full border-0 bg-transparent p-0 text-base text-zinc-900 placeholder:text-zinc-400 focus:outline-none read-only:cursor-not-allowed"
          />
        </div>

        <div id="dm-palette-results" className="max-h-[60vh] overflow-y-auto">
          {waitingBlock !== null ? renderBlock(waitingBlock) : null}
          {recentsBlock !== null ? renderBlock(recentsBlock) : null}
          {ws === null ? (
            <p className="px-4 py-6 text-sm text-zinc-500">
              Select a workspace first — search covers the workspace you have open.
            </p>
          ) : (
            <>
              {/* ---------------------------------------------------------- */}
              {/* Files — client-side path matches. No offset: opens at top.  */}
              {/* ---------------------------------------------------------- */}
              {showFilesSection ? (
                <section aria-labelledby="dm-palette-files-heading">
                  <h2
                    id="dm-palette-files-heading"
                    className="dm-section-label px-4 pt-3 pb-1"
                  >
                    Files
                  </h2>
                  {nameEntries.length === 0 ? (
                    <p className="px-4 pb-2 text-sm text-zinc-400">
                      {emptyQuery
                        ? "Type to search file names."
                        : docsLoading
                          ? // Opening the palette on a workspace whose Files
                            // pane was never expanded starts the list load
                            // right here; claiming "no matching file names"
                            // mid-drain would be wrong about a query that is
                            // about to match.
                            "Loading this workspace's files…"
                          : "No matching file names."}
                    </p>
                  ) : (
                    <ul role="listbox" aria-label="Files" className="pb-1">
                      {nameEntries.map((entry, i) => renderRow(entry, entryBase + i))}
                    </ul>
                  )}
                </section>
              ) : null}

              {/* ---------------------------------------------------------- */}
              {/* Text matches — server hits. Failure here is quiet and never */}
              {/* removes the Files section above it.                         */}
              {/* ---------------------------------------------------------- */}
              {showTextSection ? (
                <section
                  aria-labelledby="dm-palette-text-heading"
                  className="border-t border-zinc-100"
                >
                  <h2
                    id="dm-palette-text-heading"
                    className="dm-section-label px-4 pt-3 pb-1"
                  >
                    Text matches
                  </h2>
                  {textState.status === "loading" ? (
                    <p
                      role="status"
                      aria-live="polite"
                      className="px-4 pb-3 text-sm text-zinc-400"
                    >
                      Searching document text…
                    </p>
                  ) : null}
                  {textState.status === "failed" ? (
                    <div className="flex items-center gap-3 px-4 pb-3" data-dm-palette-text-failed>
                      <p className="text-sm text-zinc-500">
                        {textFailureMessage(textState.failure)}
                      </p>
                      <button
                        type="button"
                        onClick={retry}
                        className="rounded border border-zinc-300 px-2 py-0.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                      >
                        Try again
                      </button>
                    </div>
                  ) : null}
                  {textState.status === "loaded" ? (
                    <>
                      {textEntries.length === 0 ? (
                        // The host's own capability statement, in its own
                        // words, rides on the empty text result — the only
                        // moment "No text matches." on its own would be a lie
                        // of omission (issue #287). "right now" is the
                        // difference between a host with nothing wired and
                        // one that has it but cannot embed at the moment. A
                        // transient semantic failure is NOT the host saying
                        // so, and stays silent.
                        <p className="px-4 pb-3 text-sm text-zinc-400">
                          {semanticState.status === "unavailable" && semanticState.reason === "not_wired"
                            ? "No text matches. Semantic search is not available on this DraftMesh."
                            : semanticState.status === "unavailable" &&
                                semanticState.reason === "model_unavailable"
                              ? "No text matches. Semantic search is not available right now on this DraftMesh."
                              : "No text matches."}
                        </p>
                      ) : (
                        <>
                          <ul role="listbox" aria-label="Text matches" className="pb-1">
                            {textEntries.map((entry, i) => renderRow(entry, entryBase + nameCount + i))}
                          </ul>
                          {/*
                            "Narrow your search" is shown ONLY for a complete
                            sweep. On a partial one it is advice that cannot
                            work — the missing documents were never read, so a
                            narrower query would not reach them either — and
                            the honest line below replaces it (issue #228).
                          */}
                          {textState.truncated && textState.partial !== true ? (
                            <p className="px-4 pb-3 text-xs text-zinc-400">
                              More documents matched — narrow your search to see them.
                            </p>
                          ) : null}
                        </>
                      )}
                      {/*
                        Rendered even when there are NO hits, which is the case
                        it matters most in: an empty result after a truncated
                        sweep is indistinguishable from "nothing matched", and
                        that silence is what makes search look broken.
                      */}
                      {textState.partial === true ? (
                        <p className="px-4 pb-3 text-xs text-amber-500" data-testid="text-partial">
                          Some documents were not searched — try again.
                        </p>
                      ) : null}
                    </>
                  ) : null}
                </section>
              ) : null}

              {/* ---------------------------------------------------------- */}
              {/* Related — semantic hits. Absent entirely when the host has  */}
              {/* no semantic search: no banner, no retry, no explanation.    */}
              {/* ---------------------------------------------------------- */}
              {showSemanticSection ? (
                <section
                  aria-labelledby="dm-palette-semantic-heading"
                  className="border-t border-zinc-100"
                >
                  <h2
                    id="dm-palette-semantic-heading"
                    className="dm-section-label px-4 pt-3 pb-1"
                  >
                    Related
                  </h2>
                  {semanticState.status === "loading" ? (
                    // Subtle on purpose: the first semantic query in a
                    // workspace builds an index and can take a while, and this
                    // row may sit here for a long beat while the other two
                    // sections are already useful. It must read as "still
                    // thinking", never as a stall the user has to wait out.
                    <p
                      role="status"
                      aria-live="polite"
                      className="px-4 pb-3 text-sm text-zinc-400"
                    >
                      Looking for related passages…
                    </p>
                  ) : semanticState.status === "indexing" ? (
                    // The workspace has no embedding index yet. The build is
                    // already running behind this response, so the honest thing
                    // to promise is "shortly", and the honest thing NOT to do is
                    // render an empty list that reads as "nothing is related".
                    <p
                      role="status"
                      aria-live="polite"
                      className="px-4 pb-3 text-sm text-zinc-400"
                    >
                      Indexing this workspace — related passages will appear shortly.
                    </p>
                  ) : (
                    <>
                      <ul role="listbox" aria-label="Related" className="pb-1">
                        {semanticEntries.map((entry, i) =>
                          renderRow(entry, entryBase + nameCount + textCount + i)
                        )}
                      </ul>
                      {semanticState.status === "loaded" && semanticState.truncated ? (
                        <p className="px-4 pb-3 text-xs text-zinc-400">
                          More documents were related — narrow your search to see them.
                        </p>
                      ) : null}
                      {/* Issue #515: the index behind these hits is still
                          being built, so the list is honest but incomplete. */}
                      {semanticState.status === "loaded" && semanticState.indexPartial === true ? (
                        <p
                          role="status"
                          aria-live="polite"
                          data-testid="semantic-index-partial"
                          className="px-4 pb-3 text-xs text-zinc-400"
                        >
                          Still indexing this workspace — showing what's indexed so far.
                        </p>
                      ) : null}
                    </>
                  )}
                </section>
              ) : null}
            </>
          )}
          {sectionBlocks.map((block) => renderBlock(block))}
          {otherBlock !== null ? renderBlock(otherBlock) : null}
        </div>

        <div className="flex items-center gap-3.5 border-t border-zinc-200 bg-zinc-50 px-4 py-2 text-[11px] text-zinc-500">
          <span>↑↓ move</span>
          <span aria-hidden="true">·</span>
          <span>↩ open</span>
          <span aria-hidden="true">·</span>
          <span>esc close</span>
        </div>
      </div>
    </div>
  );
}
