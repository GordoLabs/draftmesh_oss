// @vitest-environment jsdom
//
// Issue #160: section deep links must reveal on the PM (Tiptap) surface when
// the target doc's sticky mode is Suggesting/Editing.
//
// The sibling spec document-view-fragment-nav.test.tsx covers the same flow
// for a Viewing-mode target, where the reveal scrolls the CM6 EditorView. In
// a PM mode that path is a no-op the user never sees: CM6 stays mounted but
// HIDDEN behind the PM projection, and PM headings carry no `id` and no
// `data-sourcepos` for either DOM lookup to find. So `revealSection` branches
// through the live PM editor instead — source offset ->
// `findPmBlockIndexAtOffset` -> `livePmChildIndexForBlock` -> that child's PM
// position -> `view.nodeDOM` (unit coverage for the two mappers:
// document-view-pm-block-index.test.ts and document-view-live-pm-index.test.ts).
//
// What this file asserts that the CM6 spec cannot express is the PM-NATIVE
// shape of the cue, which is what round-1's adversarial verify sent back:
//
//   - the highlight is a ProseMirror NODE DECORATION, so the class is on a
//     heading inside `.ProseMirror` and STAYS there across a settle (round 1
//     stamped the class directly and PM's DOM observer reverted it within a
//     tick). Asserted by querying the live DOM after flushing, not by a spy at
//     application time. Set/clear mechanics of the decoration itself live in
//     pm-section-highlight.test.ts.
//   - focus is PM-NATIVE: the editor's own `focus` command puts the CARET at
//     the section start, so the focus receiver is the contenteditable root
//     (`view.dom`) and the PM selection sits inside the heading. Nothing
//     focuses an inner `h2` any more — a persistent DOM focus on a node PM
//     manages desyncs its `hasFocus()`/selection tracking, which suggest
//     capture reads on `beforeinput`. That absence is asserted explicitly as a
//     round-1 regression guard.
//   - the scroll and the aria-live announcement land on the PM surface. This
//     is also the observable proof of the readiness HOLD: PmEditor's
//     `immediatelyRender: false` means it cannot be ready on the commit that
//     mounts the seed, so a consume-on-seed-render would have run the CM6
//     branch and touched nothing visible.
//
// Two harness notes:
//
//   - `scrollIntoView` is stubbed because jsdom implements none at all, and
//     the PM branch only scrolls when the property is a function — the stub is
//     what makes that call observable in the first place. It records the
//     RECEIVER (with its surface captured at call time), not just a count:
//     a bare `vi.fn()` can't tell the PM surface from the hidden CM6 stack.
//   - `focus` is spied the same way, but only to prove WHICH element receives
//     it; the durable state is read back from the live DOM/PM selection.
//
// requestAnimationFrame is stubbed synchronously, same as
// document-view-fragment-nav.test.tsx, so the rAF-scheduled reveal fires
// inside act() without a sleep. (Tiptap's `focus` command also defers through
// rAF, so this stub is load-bearing for the focus assertions too — which is
// why the 1200ms clear is asserted against REAL timers rather than
// `vi.useFakeTimers()`, whose default `toFake` list would swallow the stub.)
//
// Each test uses its OWN workspace id: doc-mode-memory.ts is a module-level
// Map that persists for this file's process, so a shared ws/path would let
// one test's `rememberMode` write leak into the next.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor as PmEditorInstance } from "@tiptap/core";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { createRef } from "react";
import { rememberMode, type DocMode } from "../src/ui/doc-mode-memory";
import { PmEditor, type PmEditorHandle } from "../src/editor/pm/pm-editor";
import { slugForHeadingAtOffset } from "../src/workspaces/section-anchor-resolve";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  historyPageResponse,
  versionContentResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openInspectorTab, openWorkspacePicker } from "./shell-test-utils";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs it doesn't implement. Same minimal polyfills as
// document-view-mode.test.tsx / document-view-suggest-mode.test.tsx.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

// ---------------------------------------------------------------------------
// Fixtures
//
// Deliberately SHORT (unlike the CM6 spec's 40 filler sections): PM projects
// the whole document eagerly, so length buys no coverage here and only raises
// the chance a block degrades to an `opaqueBlock` — whose DOM node is not the
// heading element these assertions look for.
// ---------------------------------------------------------------------------

const SOURCE_PATH = "source.md";
const TARGET_PATH = "target.md";

const SOURCE_CONTENT = "# Source\n\n[Jump to section](target.md#my-section)\n";
const TARGET_CONTENT =
  "# Target\n\n" +
  "## Filler One\n\nFiller body one.\n\n" +
  "## Filler Two\n\nFiller body two.\n\n" +
  "## My Section\n\nSection content here.\n";

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSPMREV${tag.padEnd(16, "0").slice(0, 16).toUpperCase()}`,
    path: `/Users/maya/pm-reveal-${tag}`,
  });
}

function docItem(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-08-29T10:00:00.000Z" };
}

function makeDocResponse(content: string, versionId: string): Response {
  return new Response(
    JSON.stringify({
      content,
      markers: [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** The two documents a case is run against. Defaults to the #160 fixtures. */
interface Fixture {
  source: string;
  target: string;
}

const DEFAULT_FIXTURE: Fixture = { source: SOURCE_CONTENT, target: TARGET_CONTENT };

/** Extra handlers are spread FIRST on purpose: a `…?versionId=…` read shares
 *  the plain document's path (MSW ignores the query), so its resolver runs
 *  before the document's and returns `undefined` to fall through to it. */
function routesFor(
  ws: ReturnType<typeof wsSummary>,
  fixture: Fixture = DEFAULT_FIXTURE,
  extra: RequestHandler[] = []
) {
  return mswFetch(
    ...extra,
    http.get(`*/v1/workspaces/${ws.ws}/docs/${SOURCE_PATH}`, () => makeDocResponse(fixture.source, "v-source")),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${TARGET_PATH}`, () => makeDocResponse(fixture.target, "v-target")),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
      docsPageResponse([docItem(SOURCE_PATH), docItem(TARGET_PATH)], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse())
  );
}

// ---------------------------------------------------------------------------
// rAF stub — synchronous, so the reveal scheduled by the consume effect runs
// inside act().
// ---------------------------------------------------------------------------

function installSyncRaf(): void {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback): number => {
    cb(performance.now());
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", (_id: number): void => {});
}

// ---------------------------------------------------------------------------
// Cue recorders
// ---------------------------------------------------------------------------

/** A cue receiver, with its surface recorded AT THE MOMENT OF THE CALL. */
interface CueReceiver {
  el: Element;
  inPm: boolean;
  /** Under a `hidden` ancestor (or itself hidden) when the call was made. */
  hidden: boolean;
}

function record(list: CueReceiver[], el: Element): void {
  // `closest` matches the element itself, so `view.dom` (which IS
  // `.ProseMirror`) counts as on-surface.
  list.push({ el, inPm: el.closest(".ProseMirror") !== null, hidden: el.closest("[hidden]") !== null });
}

/** Prototype patches installed per test. These are plain assignments, NOT
 *  `vi.spyOn`, so `vi.restoreAllMocks()` cannot undo them — without an explicit
 *  restore each test would wrap the previous test's wrapper. */
const restorePrototypePatches: Array<() => void> = [];

function installScrollSpy(): CueReceiver[] {
  const receivers: CueReceiver[] = [];
  const proto = Element.prototype as unknown as { scrollIntoView?: () => void };
  const had = "scrollIntoView" in proto;
  const original = proto.scrollIntoView;
  proto.scrollIntoView = vi.fn(function (this: Element): void {
    record(receivers, this);
  });
  restorePrototypePatches.push(() => {
    if (had) proto.scrollIntoView = original;
    else delete proto.scrollIntoView;
  });
  return receivers;
}

function installFocusSpy(): CueReceiver[] {
  const receivers: CueReceiver[] = [];
  const original = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions): void {
    record(receivers, this);
    original.call(this, options);
  };
  restorePrototypePatches.push(() => {
    HTMLElement.prototype.focus = original;
  });
  return receivers;
}

// ---------------------------------------------------------------------------
// PM introspection helpers
// ---------------------------------------------------------------------------

function pmRoot(): HTMLElement {
  const el = document.querySelector(".ProseMirror");
  if (!(el instanceof HTMLElement)) throw new Error("no .ProseMirror surface mounted");
  return el;
}

/** The live Tiptap instance, via pm-editor.tsx's `__pmEditor` back-reference
 *  on the contenteditable root (the same hook the other full-`<App/>` PM specs
 *  use — a ref cannot be threaded down this many context layers). */
function livePmEditor(): PmEditorInstance {
  const editor = (pmRoot() as HTMLElement & { __pmEditor?: PmEditorInstance }).__pmEditor;
  if (editor == null) throw new Error("no __pmEditor on the .ProseMirror node");
  return editor;
}

/** Flush microtasks and a couple of macrotask ticks — long enough for PM's own
 *  DOM observer to have re-rendered anything it was going to re-render, which
 *  is exactly what reverted the round-1 cue. */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });
}

// ---------------------------------------------------------------------------
// Render / navigation helpers (same shape as document-view-fragment-nav)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(wsPath: string): Promise<void> {
  const lastSegment = wsPath.split("/").filter((s) => s.length > 0).pop() ?? wsPath;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (option == null) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

async function openDocument(path: string): Promise<void> {
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
    );
    if (leaf == null) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** The whole flow: open `source.md` in Viewing, click its internal link, and
 *  land in `target.md` — whose remembered mode is `stickyMode`. Settles on the
 *  DECORATION being present in the live DOM (which is the fix's own signal,
 *  and needs no observer). */
async function navigateViaFragmentLink(
  tag: string,
  stickyMode: DocMode,
  fixture: Fixture = DEFAULT_FIXTURE
): Promise<{ scrolls: CueReceiver[]; focuses: CueReceiver[] }> {
  const ws = makeWs(tag);
  // The target doc's sticky mode: opening it lands straight in that mode
  // (document-view.tsx's doc-open path reads getRememberedMode and seeds
  // pmSource from the freshly-read content), which is the state #160 reported
  // broken.
  rememberMode(ws.ws, TARGET_PATH, stickyMode);

  const scrolls = installScrollSpy();
  const focuses = installFocusSpy();

  await renderAndSettle(storeWith(routesFor(ws, fixture) as unknown as typeof fetch));
  await pickWorkspace(ws.path);
  await openDocument(SOURCE_PATH);

  const link = await screen.findByRole("link", { name: "Jump to section" });
  await act(async () => {
    fireEvent.click(link, { button: 0 });
  });

  // The target opened on the PM surface (proof the sticky mode took effect —
  // otherwise this is just the CM6 path the sibling spec already covers).
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror .dm-section-highlight")).not.toBeNull();
  });

  return { scrolls, focuses };
}

afterEach(() => {
  cleanup();
  while (restorePrototypePatches.length > 0) restorePrototypePatches.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Issue #160
// ---------------------------------------------------------------------------

describe("issue #160: section deep link into a doc whose sticky mode is a PM mode", () => {
  beforeEach(() => {
    installSyncRaf();
  });

  it("highlights the named heading on the live Suggesting surface, and the highlight PERSISTS", async () => {
    await navigateViaFragmentLink("suggest", "suggest");

    // Exactly one element carries the cue, and it is the heading the fragment
    // named — not its body paragraph and not a neighbouring filler section.
    const highlighted = pmRoot().querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.tagName.toLowerCase()).toBe("h2");
    expect(highlighted[0]!.textContent ?? "").toContain("My Section");

    // ROUND-1 REGRESSION GUARD: let PM's DOM observer run. Round 1's direct
    // class stamp was reverted here (class gone, element detached) within a
    // tick; a node decoration is PM's own rendering, so it survives.
    await settle();
    const after = pmRoot().querySelector(".dm-section-highlight");
    expect(after).not.toBeNull();
    expect(after!.textContent ?? "").toContain("My Section");
    expect(after!.isConnected).toBe(true);
  });

  it("clears the highlight after the 1200ms flash", async () => {
    await navigateViaFragmentLink("expire", "suggest");
    expect(pmRoot().querySelector(".dm-section-highlight")).not.toBeNull();

    // Real timers: `vi.useFakeTimers()` fakes rAF by default, which would
    // clobber the synchronous-rAF stub the reveal (and Tiptap's own focus
    // command) depends on.
    await waitFor(
      () => {
        expect(pmRoot().querySelector(".dm-section-highlight")).toBeNull();
      },
      // Generous budget on purpose: this is a REAL-timer wait (~1.3s
      // observed), and this repo has a documented "passes in isolation, fails
      // under peak parallel load" flake class.
      { timeout: 5000 }
    );
  });

  it("places the PM caret inside the heading and focuses the contenteditable ROOT, never an inner h2", async () => {
    const { focuses } = await navigateViaFragmentLink("focus", "suggest");

    // The PM-native landing: the editor's own selection sits inside the target
    // heading, so a keyboard/AT user is where a sighted user is.
    const editor = livePmEditor();
    const $from = editor.state.selection.$from;
    expect($from.depth).toBeGreaterThan(0);
    const topLevel = $from.node(1);
    expect(topLevel.type.name).toBe("heading");
    expect(topLevel.textContent).toContain("My Section");

    // ROUND-1 REGRESSION GUARD: no cue focuses a node PM manages. A persistent
    // DOM focus on an inner element desyncs PM's hasFocus()/selection
    // tracking, which suggest capture reads on `beforeinput`.
    const innerHeadingFocuses = focuses.filter(
      (r) => r.el.tagName.toLowerCase() === "h2" && (r.el.textContent ?? "").includes("My Section")
    );
    expect(innerHeadingFocuses).toEqual([]);

    // What DOES take focus is the contenteditable root itself.
    const root = pmRoot();
    expect(focuses.some((r) => r.el === root)).toBe(true);
    expect(document.activeElement).toBe(root);

    // Issue #179's INVERSE guard, asserted here because this is the cheapest
    // place an EDITABLE PM surface is already mounted and focused. The
    // read-only case stamps `tabindex="-1"` on this same root to make it
    // programmatically focusable; while editable, Tiptap's own core Tabindex
    // extension owns the attribute and contributes `tabindex="0"` — the
    // readOnly-sync effect must NOT touch it here (its first cut ran
    // `removeAttribute`, durably deleting Tiptap's value — adversarial-verify
    // finding), so what this asserts is Tiptap's value surviving, and
    // specifically not "-1".
    expect(livePmEditor().isEditable).toBe(true);
    expect(root.getAttribute("tabindex")).toBe("0");
  });

  it("announces the section by name in the live region", async () => {
    await navigateViaFragmentLink("announce", "suggest");

    await waitFor(() => {
      const liveRegion = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((n) =>
        (n.textContent ?? "").includes("Scrolled to")
      );
      expect(liveRegion).not.toBeUndefined();
      expect(liveRegion?.textContent ?? "").toContain("My Section");
    });
  });

  it("scrolls the PM-surface heading into view", async () => {
    const { scrolls } = await navigateViaFragmentLink("scroll", "suggest");

    // The whole point of #160: the pre-fix path dispatched the scroll at the
    // HIDDEN CM6 view.
    const pmScrolls = scrolls.filter((r) => r.inPm);
    expect(pmScrolls.length).toBeGreaterThan(0);
    expect(
      pmScrolls.some(
        (r) => r.el.tagName.toLowerCase() === "h2" && (r.el.textContent ?? "").includes("My Section")
      )
    ).toBe(true);
  });

  it("does the same for a sticky Editing mode (the branch is PM-surface-wide, not suggest-specific)", async () => {
    // `revealSection` keys off the PmEditor ref rather than reading `mode`,
    // and PmEditor mounts for BOTH PM modes — so Editing must behave
    // identically. (Editing also mounts the formatting toolbar; nothing about
    // the reveal changes.)
    const { scrolls } = await navigateViaFragmentLink("edit", "edit");

    await settle();
    const highlighted = pmRoot().querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.textContent ?? "").toContain("My Section");

    const topLevel = livePmEditor().state.selection.$from.node(1);
    expect(topLevel.type.name).toBe("heading");
    expect(topLevel.textContent).toContain("My Section");

    expect(scrolls.filter((r) => r.inPm).length).toBeGreaterThan(0);
  });

  it("cues nothing on the hidden CM6 stack (no second, invisible reveal)", async () => {
    const { scrolls, focuses } = await navigateViaFragmentLink("nodupe", "suggest");

    // The hidden CM6 stack renders a "My Section" heading of its own, so a
    // cue that reached it would show up here as a receiver recorded OUTSIDE
    // .ProseMirror. In a PM mode such a cue is invisible to the user and a
    // stray focus target for assistive tech — there must be none.
    // Matched narrowly on the heading element itself: a receiver like
    // `<body>` trivially "contains" the section text and says nothing about
    // which surface was revealed.
    const sectionCues = [...focuses, ...scrolls].filter(
      (r) => r.el.tagName.toLowerCase() === "h2" && (r.el.textContent ?? "").trim() === "My Section"
    );
    // Positive arm first: the PM scroll receiver IS such a heading, so the
    // negative below is a real filter and not a vacuous one.
    expect(sectionCues.length).toBeGreaterThan(0);
    expect(sectionCues.filter((r) => !r.inPm)).toEqual([]);

    // The hidden CM6 surface must carry no highlight either — the PM branch
    // clears any CM6-surface leftover before setting its own decoration.
    const cm6Highlights = Array.from(document.querySelectorAll(".dm-section-highlight")).filter(
      (el) => el.closest(".ProseMirror") === null
    );
    expect(cm6Highlights).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issues #179 / #180 — the two gaps #160's adversarial verify split out.
//
// Both need a reveal that fires on an ALREADY-OPEN document, because the
// fragment consume above runs at doc-open, before any of this file's
// arrangements can be made. That entry point is `props.pendingOffset` — the
// command palette's text-hit jump (connection-screens.tsx `onPaletteActivate`:
// a hit on the already-open doc skips the re-open entirely and just sets a
// fresh pendingOffset), consumed by document-view.tsx's second consume effect
// through the SAME `revealSection`. One mechanism, used by both cases.
// ---------------------------------------------------------------------------

/** #180 fixture. An escaped bracket (`\[`) in a heading's text is a form
 *  md-to-pm will not stand in for (the serializer writes it unescaped, and
 *  `acceptConvertedArm`'s arm 3 refuses a bracket in a text value in any
 *  written form), so the whole ATXHeading2
 *  block degrades to an `opaqueBlock` island — verified in-test via
 *  `div.pm-island`, not assumed. (The bare-URL autolink this fixture used
 *  before became editable in U3.1, #1456.)
 *
 *  The slug is MINTED from the target line with `slugForHeadingAtOffset`,
 *  as the produce side would: it slugs the source line and knows nothing of
 *  PM convertibility, which is exactly why #180 exists — a mintable link
 *  whose target has no heading node on the PM surface. */
const DEGRADED_HEADING = "## My Section \\[draft]";
/** A link-reference DEFINITION is also non-editable for md-to-pm, so it gives
 *  the #180 negative case an opaque block that is NOT a heading. */
const REF_DEFINITION = "[r1]: https://example.com";

const DEGRADED_TARGET_CONTENT =
  "# Target\n\n" +
  "## Filler One\n\nFiller body one.\n\n" +
  DEGRADED_HEADING +
  "\n\nSection content here.\n\n" +
  REF_DEFINITION +
  "\n";
const DEGRADED_SLUG = slugForHeadingAtOffset(
  DEGRADED_TARGET_CONTENT,
  DEGRADED_TARGET_CONTENT.indexOf(DEGRADED_HEADING)
);
const DEGRADED_SOURCE_CONTENT = `# Source\n\n[Jump to section](target.md#${DEGRADED_SLUG})\n`;
const DEGRADED_FIXTURE: Fixture = {
  source: DEGRADED_SOURCE_CONTENT,
  target: DEGRADED_TARGET_CONTENT,
};

/** Offset of `DEGRADED_HEADING`'s `#` in the source — the heading LINE start,
 *  which is what the fragment resolver hands `revealSection`. */
const DEGRADED_HEADING_OFFSET = DEGRADED_TARGET_CONTENT.indexOf(DEGRADED_HEADING);
/** Deliberately MID-block: a few bytes into the ref-definition island, so
 *  neither #180 guard can fire (the block's `from` is not within the ATX
 *  indent window of this offset, and no heading starts here). */
const MID_OPAQUE_OFFSET = DEGRADED_TARGET_CONTENT.indexOf(REF_DEFINITION) + 4;

/** A heading carrying a PLAIN html comment and an escaped bracket degrades to
 *  an island (the bracket, as above: inline HTML alone became editable in
 *  U3.1, #1456), and its scanned SOURCE text keeps the comment bytes — contracts'
 *  `headingTextAtOffset` strips inline markdown only. The announcement must
 *  strip every comment span (adversarial-verify finding on #180's first cut:
 *  a marker-shaped comment would otherwise read its raw envelope, JSON
 *  payload included, into aria-live). The slug is MINTED here rather than
 *  hand-computed — comment bytes change what github-slugger sees, and the
 *  produce side would mint against exactly this line. */
const COMMENT_HEADING = "## Release Notes \\[beta] <!-- reviewer note -->";
const COMMENT_TARGET_CONTENT = "# Target\n\n" + COMMENT_HEADING + "\n\nBody text.\n";
const COMMENT_HEADING_OFFSET = COMMENT_TARGET_CONTENT.indexOf(COMMENT_HEADING);
const COMMENT_SLUG = slugForHeadingAtOffset(COMMENT_TARGET_CONTENT, COMMENT_HEADING_OFFSET);
const COMMENT_FIXTURE: Fixture = {
  source: `# Source\n\n[Jump to section](target.md#${COMMENT_SLUG})\n`,
  target: COMMENT_TARGET_CONTENT,
};

/** Plain-heading target, opened directly (no fragment link) for #179. */
const PLAIN_TARGET_CONTENT = TARGET_CONTENT;
const MY_SECTION_OFFSET = PLAIN_TARGET_CONTENT.indexOf("## My Section");

const VOLD = "01VOLD00000000000000000001";
const VCUR = "01VCUR00000000000000000001";
const VOLD_CONTENT = "# Target\n\nOld content from yesterday.\n";

/** 200 for POST /v1/workspaces/{ws}/search, text mode. */
function searchTextResponse(offset: number, path = TARGET_PATH): Response {
  return new Response(
    JSON.stringify({
      mode: "text",
      hits: [{ path, score: 0.9, snippet: "…my section…", offset }],
      truncated: false,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** Open the palette (Cmd-K is a DOCUMENT-level listener in ProtectedShell),
 *  settle the 200ms text-search debounce on REAL timers — same reason the
 *  1200ms clear above uses them — and activate the single text hit. Rows
 *  activate on `mousedown`, not click (command-palette.tsx keeps the input
 *  focused). */
async function paletteJumpToTextHit(): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document, { key: "k", metaKey: true });
  });
  const input = await screen.findByRole("combobox");
  await act(async () => {
    fireEvent.change(input, { target: { value: "section" } });
  });
  const row = await waitFor(
    () => {
      const list = screen.getByRole("listbox", { name: "Text matches" });
      const options = within(list).getAllByRole("option");
      if (options.length === 0) throw new Error("no text hits yet");
      return options[0]!;
    },
    { timeout: 3000 }
  );
  await act(async () => {
    fireEvent.mouseDown(row);
  });
}

/** Open `target.md` DIRECTLY in `stickyMode` (no fragment link), with the
 *  palette's search route wired to return one text hit at `hitOffset`. */
async function openTargetWithPalette(
  tag: string,
  stickyMode: DocMode,
  hitOffset: number,
  fixture: Fixture,
  extra: RequestHandler[] = []
): Promise<{ scrolls: CueReceiver[]; focuses: CueReceiver[] }> {
  const ws = makeWs(tag);
  rememberMode(ws.ws, TARGET_PATH, stickyMode);

  const scrolls = installScrollSpy();
  const focuses = installFocusSpy();

  const routes = routesFor(ws, fixture, [
    http.post(`*/v1/workspaces/${ws.ws}/search`, () => searchTextResponse(hitOffset)),
    ...extra,
  ]);
  await renderAndSettle(storeWith(routes as unknown as typeof fetch));
  await pickWorkspace(ws.path);
  await openDocument(TARGET_PATH);

  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  return { scrolls, focuses };
}

/** History routes for `target.md`: a current version and one prior one. */
function historyRoutesFor(wsId: string): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${wsId}/docs/${TARGET_PATH}/history`, () =>
      historyPageResponse(
        [
          { versionId: VCUR, when: "Today 3:00 PM", whatChanged: "Edited target.md" },
          { versionId: VOLD, when: "Yesterday 10:00 AM", whatChanged: "Added target.md" },
        ],
        null
      )
    ),
    http.get(`*/v1/workspaces/${wsId}/docs/${TARGET_PATH}`, ({ request }) => {
      const versionId = new URL(request.url).searchParams.get("versionId");
      if (versionId === VOLD) return versionContentResponse(VOLD_CONTENT);
      if (versionId === VCUR) return versionContentResponse(PLAIN_TARGET_CONTENT);
      return undefined;
    }),
  ];
}

/** Preview a prior version: select it in the history panel, which sets
 *  `previewContent`, hides the live surface and so clears
 *  `canModify` (document-view.tsx:3245) — which is PmEditor's `readOnly`.
 *
 *  NOTE for the reader: `canModify`'s own comment says a doc-level/grant
 *  read-only flag is FUTURE work, so there is no capability fixture that
 *  produces this state. The version preview is a real, shipped read-only
 *  overlay and drives the exact same prop, which is what #179 is about. */
async function previewPriorVersion(): Promise<void> {
  await act(async () => {
    await openInspectorTab("History");
  });
  const list = await screen.findByRole("list", { name: "Version history" });
  const rows = within(list)
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-label") !== null);
  await act(async () => {
    fireEvent.click(rows[1]!);
  });
  await waitFor(() => {
    expect(livePmEditor().isEditable).toBe(false);
  });
}

describe("issue #179: the section cue on a READ-ONLY PM surface", () => {
  beforeEach(() => {
    installSyncRaf();
  });

  it("stamps tabindex=-1 at mount when the editor is born read-only", async () => {
    // Round-2 verify finding 5: every other read-only case in this file
    // TRANSITIONS into read-only (via the history preview), but #179's
    // motivating state — a read-only grant sticky in Suggesting — mounts
    // read-only from render one. The stamp is guarded by `isDestroyed`, so a
    // future mount-ordering refactor could silently skip it there while every
    // transition case stayed green; this pins the mount path directly.
    const ref = createRef<PmEditorHandle>();
    await act(async () => {
      render(<PmEditor ref={ref} source={"## A\n\nBody.\n"} readOnly />);
    });
    await waitFor(() => expect(ref.current?.editor ?? null).not.toBeNull());
    const root = ref.current!.editor!.view.dom as HTMLElement;
    expect(root.getAttribute("contenteditable")).toBe("false");
    expect(root.getAttribute("tabindex")).toBe("-1");
  });

  it("stamps tabindex=-1 on the contenteditable root and lands DOM focus there", async () => {
    // Read mode: a read-only PM surface that is actually on screen. (#1700:
    // this case used to reach read-only through the history preview, which
    // HIDES the surface it then asserted focus on.)
    const { scrolls } = await openTargetWithPalette("readonly", "view", MY_SECTION_OFFSET, DEFAULT_FIXTURE);

    // POSITIVE ARM FIRST (the line-473 discipline): without a genuinely
    // read-only surface the activeElement assertion below is vacuous — PM's
    // own focus() already focuses the root when editable.
    expect(livePmEditor().isEditable).toBe(false);
    expect(pmRoot().getAttribute("tabindex")).toBe("-1");
    expect(pmRoot().closest("[hidden]")).toBeNull();

    await paletteJumpToTextHit();
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-section-highlight")).not.toBeNull();
    });

    // (b) DOM focus actually landed. prosemirror-view's own focus() skips the
    // DOM focus while not editable, so this is only true because the reveal
    // path focuses `view.dom` itself.
    expect(document.activeElement).toBe(pmRoot());

    // (c) the decoration is on the named heading, inside the PM surface.
    const highlighted = pmRoot().querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.tagName.toLowerCase()).toBe("h2");
    expect(highlighted[0]!.textContent ?? "").toContain("My Section");

    // (d) and the section is named in the live region.
    await waitFor(() => {
      const liveRegion = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((n) =>
        (n.textContent ?? "").includes("Scrolled to")
      );
      expect(liveRegion).not.toBeUndefined();
      expect(liveRegion?.textContent ?? "").toContain("My Section");
    });

    expect(scrolls.filter((r) => r.inPm).length).toBeGreaterThan(0);
  });
});

describe("issue #1700: a section reveal while the history preview hides the live surface", () => {
  beforeEach(() => {
    installSyncRaf();
  });

  it("leaves the preview, then cues a VISIBLE heading: nothing focused or highlighted sits under [hidden]", async () => {
    const ws = makeWs("preview-reveal");
    // `openTargetWithPalette` re-derives the same ws id from the same tag.
    const { focuses } = await openTargetWithPalette(
      "preview-reveal",
      "suggest",
      MY_SECTION_OFFSET,
      DEFAULT_FIXTURE,
      historyRoutesFor(ws.ws)
    );

    // POSITIVE ARM: the preview is up and the live surface is under `hidden`.
    await previewPriorVersion();
    expect(screen.queryByRole("region", { name: "Preview of a prior version — read only" })).not.toBeNull();
    expect(pmRoot().closest("[hidden]")).not.toBeNull();
    focuses.length = 0;

    await paletteJumpToTextHit();
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-section-highlight")).not.toBeNull();
    });

    // The preview is gone and the live document is back on screen.
    expect(screen.queryByRole("region", { name: "Preview of a prior version — read only" })).toBeNull();

    // The highlighted heading is visible.
    const highlighted = pmRoot().querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.textContent ?? "").toContain("My Section");
    expect(highlighted[0]!.closest("[hidden]")).toBeNull();

    // Focus landed on the visible surface, and no focus call during the
    // reveal went to an element under `hidden` (what a browser would refuse).
    expect(document.activeElement).toBe(pmRoot());
    expect(document.activeElement?.closest("[hidden]")).toBeNull();
    expect(focuses.filter((r) => r.inPm).length).toBeGreaterThan(0);
    expect(focuses.filter((r) => r.inPm && r.hidden)).toEqual([]);

    // And only now is the section named.
    await waitFor(() => {
      const liveRegion = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((n) =>
        (n.textContent ?? "").includes("Scrolled to")
      );
      expect(liveRegion?.textContent ?? "").toContain("My Section");
      expect(liveRegion?.closest("[hidden]")).toBeNull();
    });
  });
});

describe("issue #180: the section cue when the target HEADING degraded to an opaque island", () => {
  beforeEach(() => {
    installSyncRaf();
  });

  it("cues the island and announces the SOURCE heading text, never the island chrome", async () => {
    const { scrolls } = await navigateViaFragmentLink("degraded", "suggest", DEGRADED_FIXTURE);

    // The fixture only proves anything if the block REALLY degraded: a
    // heading node would make every assertion below pass for the wrong
    // reason (it would just be the #160 path again).
    const island = pmRoot().querySelector('div.pm-island[data-kind="ATXHeading2"]');
    expect(island).not.toBeNull();
    // …and it is THIS heading that degraded, carrying the island chrome whose
    // label must not reach the live region (assertion (b) below).
    expect(island!.textContent ?? "").toContain(DEGRADED_HEADING);
    expect(island!.textContent ?? "").toContain("Edit in code view");

    // (a) the decoration landed on the island's own block DOM.
    await settle();
    const highlighted = pmRoot().querySelectorAll(".dm-section-highlight");
    expect(highlighted.length).toBe(1);
    expect(highlighted[0]!.matches("div.pm-island")).toBe(true);
    expect(highlighted[0]!.isConnected).toBe(true);

    // (b) the announcement is derived from the SOURCE heading line. The
    // island's textContent is its chrome + raw text, so a node.textContent
    // announcement would leak the "Edit in code view" button label.
    const liveRegion = await waitFor(() => {
      const region = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((n) =>
        (n.textContent ?? "").includes("Scrolled to")
      );
      expect(region).not.toBeUndefined();
      return region!;
    });
    expect(liveRegion.textContent ?? "").toContain("My Section");
    expect(liveRegion.textContent ?? "").not.toContain("Edit in code view");

    // (c) the scroll went to the island element on the PM surface.
    const pmScrolls = scrolls.filter((r) => r.inPm);
    expect(pmScrolls.length).toBeGreaterThan(0);
    expect(pmScrolls.some((r) => r.el === island)).toBe(true);
  });

  it("strips comment bytes from the announcement of a comment-degraded heading", async () => {
    await navigateViaFragmentLink("commenthd", "suggest", COMMENT_FIXTURE);

    // Degradation control — same rationale as the case above: a heading node
    // would announce clean text for the wrong reason (node.textContent never
    // contained the comment).
    const island = pmRoot().querySelector('div.pm-island[data-kind="ATXHeading2"]');
    expect(island).not.toBeNull();

    await settle();
    const liveRegion = await waitFor(() => {
      const region = Array.from(document.querySelectorAll('[aria-live="polite"]')).find((n) =>
        (n.textContent ?? "").includes("Scrolled to")
      );
      expect(region).not.toBeUndefined();
      return region!;
    });
    expect(liveRegion.textContent ?? "").toContain("Release Notes");
    // The comment span — delimiters AND inner bytes — never reaches aria-live.
    expect(liveRegion.textContent ?? "").not.toContain("<!--");
    expect(liveRegion.textContent ?? "").not.toContain("reviewer note");
  });

  it("still gives a MID-opaque-block offset scroll-only — no highlight, no announcement", async () => {
    // The negative arm of the same guard: the ref-definition island is opaque
    // too, but no heading starts at this offset (and the offset is inside the
    // block, not at its `from`), so inventing a section name would announce
    // the wrong thing. The scroll — the load-bearing part — still happens.
    const { scrolls } = await openTargetWithPalette(
      "midopaque",
      "suggest",
      MID_OPAQUE_OFFSET,
      DEGRADED_FIXTURE
    );

    await paletteJumpToTextHit();

    // Positive control: the reveal DID run and scrolled an opaque island on
    // the PM surface. Without this the two negatives below are vacuous.
    await waitFor(() => {
      // Pinned to the ref-definition island specifically: matching any
      // `.pm-island` would also be satisfied by the degraded HEADING island
      // in this same fixture, i.e. by the reveal landing somewhere else.
      const hits = scrolls.filter(
        (r) => r.inPm && r.el.matches('div.pm-island[data-kind="LinkReference"]')
      );
      expect(hits.length).toBeGreaterThan(0);
    });

    await settle();
    expect(document.querySelectorAll(".dm-section-highlight").length).toBe(0);
    expect(
      Array.from(document.querySelectorAll('[aria-live="polite"]')).some((n) =>
        (n.textContent ?? "").includes("Scrolled to")
      )
    ).toBe(false);
  });
});
