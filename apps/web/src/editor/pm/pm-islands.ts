// Phase 2a read-only islands: the NodeView that renders a locked, non-editable
// projection of an opaqueBlock, plus the ProseMirror plugin that preserves
// opaqueBlock nodes across sweeping destructive edits (cross-boundary
// selection deletes, Select-All + Delete). Both are keyed strictly to the
// `opaqueBlock` node type — a future marker-chip atom must remain deletable,
// so nothing here generalizes to "any atom node". The guard extension also
// installs the code-block join guard (#1458) and the frontmatter atom's own
// guard (#1459, pm-frontmatter.ts). The "Frontmatter" kind below is reachable
// only from a schema without the frontmatter node.
import { Extension } from "@tiptap/core";
import type { AnyExtension, NodeViewRendererProps } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Selection } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import type { Decoration, EditorView, NodeView as PMNodeView } from "@tiptap/pm/view";
import { tableCellAt, tableSpanAt, type TableSpan } from "@draftmesh/contracts";

import { ASSET_SRC_ATTR, renderBlockHtml } from "../block-render";
import { classifyImageSrc, decodeAssetTarget, docRefHref, resolveDocPath } from "../../ui/doc-links";
import type { AssetLease } from "../../workspaces/asset-cache";
import type { DocRefResolver } from "../../workspaces/doc-ref-resolver";
import { codeBlockJoinGuard } from "./pm-code-block";
import { frontmatterGuard } from "./pm-frontmatter";
import type { PmImageAssets } from "./pm-image";
import { islandPaintOf, paintIslandContent } from "./pm-island-paint";
import { OpaqueBlock, stripMarkerCommentsForDisplay } from "./pm-schema";

export interface IslandOptions {
  /** Invoked when the user activates an island's "Edit in code view" affordance. STORY-007: also reports the island's verbatim raw bytes, so the caller can re-locate it in the CM6 buffer by content (parse-time offsets go stale after edits). */
  onEditInCodeView?: (sourceFrom: number, kind: string, rawText: string) => void;
  /**
   * #1187: whether the viewer can save in code view. "Edit in code view" is
   * offered only when this reads true; anyone else (a suggester or commenter)
   * gets the reason the block is locked instead of a button into a Source view
   * they cannot type in. Omitted means the button is offered (the pre-#1187
   * behavior, kept for the scaffold call sites). Live: the viewer's grant can
   * resolve after the island's NodeView is built, so the NodeView subscribes.
   */
  codeEditGate?: IslandCodeEditGate;
  /**
   * #1460 U4 (P9): true while the editor is in View (Read). The island then
   * renders its content plainly — no "source-only" notice, no "Edit in code
   * view" button — as the rendered CodeMirror surface drew those blocks.
   * Live, like `codeEditGate`. Omitted means never reading.
   */
  readingGate?: IslandCodeEditGate;
  /**
   * #1460 U4: the document's asset config, read live, so a document-relative
   * image inside an island (block-render.ts's srcless `img[data-dm-asset-src]`)
   * shows its bytes, through the document's cache when it has one — what the
   * deleted CodeMirror rendered surface's widgets did. Omitted: the island
   * reads the live `image` extension's own `getAssets` (pm-image.ts), so it
   * hydrates whatever the editor's images hydrate. Null: alt text stays.
   */
  getAssets?: () => PmImageAssets | null;
  /**
   * #1460 U4 (#883): the live document-reference resolver and the document's
   * path. An inert `span[data-dm-docref]` the resolver names becomes the same
   * `a[data-dm-autolink="doc"]` the rendered surface drew; a change of either
   * re-runs over every mounted island (the dmReferences refresh transaction
   * reaches the plugin view below). Omitted: references stay text.
   */
  getDocRefResolver?: () => DocRefResolver | null;
  getDocRefFromPath?: () => string | null;
}

/** #1187: a live boolean the island NodeViews read and follow. */
export interface IslandCodeEditGate {
  get(): boolean;
  /** Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

/** #1187: a minimal mutable {@link IslandCodeEditGate} — `set` notifies only on a change. */
export function createIslandCodeEditGate(initial: boolean): IslandCodeEditGate & { set(next: boolean): void } {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (next === value) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Transaction meta flag: programmatic whole-doc replacement — the island preservation guard must not run. */
export const ISLAND_GUARD_BYPASS = "opaqueBlockPreservationBypass";

/** Human-facing label per opaqueBlock `kind`, used for both the wrapper's aria-label and the button's. */
function kindLabel(kind: string): string {
  switch (kind) {
    case "Table":
      return "Table";
    case "FencedCode":
    case "CodeBlock":
      return "Code block";
    case "Frontmatter":
      return "Document metadata";
    default:
      return "Content block";
  }
}

// Kinds block-render.ts's ReactMarkdown pipeline (remark-gfm + remark-frontmatter,
// skipHtml) can faithfully turn into final visual HTML. Everything else — raw
// HTML blocks, HTML comments, and any kind we don't specifically recognize —
// renders as inert plain text instead, so untrusted rawText is never parsed as
// markup (fail-closed by default, per the "Missing-range defensive case").
// #1460 U4: in Read every kind renders through block-render.ts, as the deleted
// CodeMirror rendered surface drew every block (a paragraph or list the
// projection refused included); its skipHtml and marker strip still apply.
const MARKDOWN_RENDERABLE_KINDS: ReadonlySet<string> = new Set([
  "Table",
  "FencedCode",
  "CodeBlock",
  "Frontmatter",
]);

function buildIslandContent(rawText: string, kind: string, sourceFrom: number, reading: boolean): HTMLElement {
  const container = document.createElement("div");
  container.className = "pm-island-content";
  let rendered: string | null = null;
  if (reading || MARKDOWN_RENDERABLE_KINDS.has(kind)) {
    // Never-white-screen (WEB-010): a renderer failure on one pathological
    // block degrades that block to its source text below rather than taking
    // the editor down — the guarantee the CM6 rendered surface's widgets gave
    // before #1460 U4 moved View onto this surface.
    try {
      rendered = renderBlockHtml(rawText, sourceFrom);
    } catch (err) {
      console.error("[pm-islands] rendering an island threw; showing its source instead.", err);
    }
  }
  if (rendered !== null) {
    // Safe: renderBlockHtml renders via ReactMarkdown with skipHtml, so any
    // raw HTML embedded in rawText is stripped before it ever reaches innerHTML.
    container.innerHTML = rendered;
  } else {
    // rawText is untrusted (verbatim source bytes) — plain text node only.
    // Display-only: strip any glued `@draftmesh` marker comment out of what's
    // shown (a block demoted to opaque solely because a marker comment sat
    // glued to prose with no blank line would otherwise leak the marker's
    // raw envelope bytes as visible text). The node's `rawText` attr — used
    // for the "Edit in code view" callback and for round-trip serialization —
    // is untouched; only this `<pre>`'s displayed text is affected. See
    // stripMarkerCommentsForDisplay's doc comment (pm-schema.ts) for why
    // conservative, lexical-only stripping here is safe.
    const pre = document.createElement("pre");
    pre.textContent = stripMarkerCommentsForDisplay(rawText);
    container.appendChild(pre);
  }
  return container;
}

/**
 * #1187: why a source-only block can't be redlined, and what to do instead.
 * Shared by the selection menu's greyed "Suggest edit" caption and, for a
 * viewer who can't save in code view, the island's own notice (an editor's
 * notice keeps pointing at the button beneath it). The second half depends on
 * that right: an editor is pointed at code view, anyone else at an editor.
 */
export function islandLockedReason(kind: string, canEditInCodeView: boolean): string {
  if (kind === "Table") {
    // #1172 Unit 2: a table's cells can be redlined, so this is the reason
    // for a table that can't be (see `redlinableTableAt`).
    const tableFix = canEditInCodeView ? "edit it in code view" : "ask an editor to change it";
    return `This table uses formatting DraftMesh can't rewrite exactly, so it can't be redlined here. Comment on it, or ${tableFix}.`;
  }
  const fix = canEditInCodeView ? "edit it in code view" : "ask an editor to change it";
  if (kind === "FencedCode" || kind === "CodeBlock") {
    // #1458: most code blocks are editable now; the ones still islands are
    // shapes the editor cannot rewrite exactly (code holding `@draftmesh`
    // envelope text, an indented fence, mixed line endings, an indented
    // block with mixed prefixes).
    return `This code block is written in a way DraftMesh can't rewrite exactly, so it can't be redlined here. Comment on the code, or ${fix}.`;
  }
  return `This block can't be redlined yet. Comment on it, or ${fix}.`;
}

/** #1172 Unit 2: what the island notice tells a viewer who can't edit in code view, about a table they can redline. */
export const TABLE_REDLINE_NOTICE = "Select text in a cell to suggest a change to it, or comment on the table.";

/**
 * #1172 Unit 2: the GFM table starting at `start` can be redlined a cell at a
 * time. Spec D7's source-level tests: our line rule finds a header and
 * delimiter row there, and every row has the header's cell count (a ragged
 * row renders padded or truncated, so it can never be written back as shown).
 */
export function redlinableTableAt(source: string, start: number): TableSpan | null {
  const table = tableSpanAt(source, start);
  if (table === null || table.start !== lineStartOf(source, start)) return null;
  let header: number | null = null;
  for (let at = table.start; at <= table.end; ) {
    const nl = source.indexOf("\n", at);
    const lineEnd = nl === -1 || nl > table.end ? table.end : nl;
    const cell = tableCellAt(source, firstCellOffset(source, at, lineEnd));
    if (cell !== null) {
      header ??= cell.headerCellCount;
      if (cell.rowCellCount !== header) return null;
    }
    if (nl === -1 || nl >= table.end) break;
    at = nl + 1;
  }
  return table;
}

/** Offset of the first non-whitespace character: where an island's table rows begin. */
export function leadingSpaceLength(source: string): number {
  return source.length - source.trimStart().length;
}

function lineStartOf(source: string, offset: number): number {
  return source.lastIndexOf("\n", offset - 1) + 1;
}

/** An offset inside the first cell of the line [start, end): past any indent and leading pipe. */
function firstCellOffset(source: string, start: number, end: number): number {
  let i = start;
  while (i < end && (source[i] === " " || source[i] === "\t")) i++;
  return source[i] === "|" ? i + 1 : i;
}

// -- #1460 U4: images and document references inside an island -------------
//
// block-render.ts's static markup withholds a document-relative image's `src`
// (`data-dm-asset-src`) and leaves a document reference as an inert span; the
// deleted CodeMirror rendered surface filled both in per block widget. The
// island NodeView does it now, in every mode, with the same rules: an image
// leases from the document's cache (pm-image.ts's path) or, without one,
// fetches and mints its own object URL; a reference upgrades to an anchor only
// when the resolver names its target.

/** The asset and reference services an island's content is hydrated against. */
interface IslandServices {
  assets: () => PmImageAssets | null;
  docRefResolver: () => DocRefResolver | null;
  docRefFromPath: () => string | null;
}

/** What one rendered island content element was last hydrated against. */
interface DocRefStamp {
  resolver: DocRefResolver | null;
  fromPath: string | null;
}
const docRefStamps = new WeakMap<HTMLElement, DocRefStamp>();

function servicesOf(options: IslandOptions, editor: Editor | undefined): IslandServices {
  return {
    assets: () => {
      if (options.getAssets !== undefined) return options.getAssets();
      // The live `image` extension's own getter (pm-image.ts), so islands
      // hydrate exactly what the editor's images do.
      const image = editor?.extensionManager.extensions.find((extension) => extension.name === "image");
      const getAssets = (image?.options as { getAssets?: unknown } | undefined)?.getAssets;
      return typeof getAssets === "function" ? ((getAssets as () => PmImageAssets | null)() ?? null) : null;
    },
    docRefResolver: () => options.getDocRefResolver?.() ?? null,
    docRefFromPath: () => options.getDocRefFromPath?.() ?? null,
  };
}

/** Attributes the reference upgrade owns; never carried back onto the inert span. */
const DOCREF_OWNED_ATTRS: ReadonlySet<string> = new Set(["href", "data-dm-autolink"]);

/** Swap `from` for a `tagName` element with the same attributes (minus `skip`), MOVING its children, so suggestion spans and `data-sourcepos` survive. */
function retag(from: Element, tagName: string, skip: ReadonlySet<string>): Element {
  const to = from.ownerDocument.createElement(tagName);
  for (const attr of Array.from(from.attributes)) {
    if (!skip.has(attr.name)) to.setAttribute(attr.name, attr.value);
  }
  while (from.firstChild !== null) to.appendChild(from.firstChild);
  from.replaceWith(to);
  return to;
}

/**
 * Resolve every document reference in `content`: one the resolver names is
 * an `a[href][data-dm-autolink="doc"]`, one it does not is (or goes back to)
 * the inert span. Idempotent both ways; the anchor keeps `data-dm-docref`.
 */
export function hydrateIslandDocRefs(content: HTMLElement, resolver: DocRefResolver | null, fromPath: string | null): void {
  docRefStamps.set(content, { resolver, fromPath });
  for (const el of Array.from(content.querySelectorAll("[data-dm-docref]"))) {
    const token = el.getAttribute("data-dm-docref") ?? "";
    const fragment = el.getAttribute("data-dm-docref-fragment") ?? undefined;
    const resolved =
      resolver === null || fromPath === null || token === "" ? null : resolver.resolveDoc(fromPath, { path: token });
    const isAnchor = el.tagName === "A";
    if (resolved === null) {
      if (isAnchor) retag(el, "span", DOCREF_OWNED_ATTRS);
      continue;
    }
    const href = docRefHref(resolved, fragment);
    const anchor = isAnchor ? el : retag(el, "a", DOCREF_OWNED_ATTRS);
    if (anchor.getAttribute("href") !== href) anchor.setAttribute("href", href);
    anchor.setAttribute("data-dm-autolink", "doc");
  }
}

function markAssetLoaded(img: Element, url: string): void {
  img.setAttribute("src", url);
  img.setAttribute("data-dm-asset-state", "loaded");
  img.classList.add("dm-asset-image");
}

/**
 * The image half of one island's hydration: `hydrate(content)` fills the
 * srcless asset images of freshly rendered content and lets go of whatever
 * the previous content held; `release()` lets go of everything (destroy).
 * Leases come from the document's cache, which owns revocation; without a
 * cache each image is fetched and its object URL revoked here.
 */
function createIslandImages(services: IslandServices) {
  let leases: AssetLease[] = [];
  let minted: string[] = [];
  let generation = 0;
  let unsubscribeRefresh: (() => void) | null = null;
  let current: HTMLElement | null = null;

  const letGo = (oldLeases: AssetLease[], oldMinted: string[]): void => {
    for (const lease of oldLeases) lease.release();
    for (const url of oldMinted) URL.revokeObjectURL(url);
  };

  const hydrate = (content: HTMLElement, refresh = false): void => {
    const previousLeases = leases;
    const previousMinted = minted;
    leases = [];
    minted = [];
    const mine = ++generation;
    current = content;
    const waits: Array<Promise<unknown>> = [];
    const imgs = Array.from(content.querySelectorAll(`img[${ASSET_SRC_ATTR}]`));
    const assets = imgs.length === 0 ? null : services.assets();
    if (assets !== null) {
      for (const img of imgs) {
        const classified = classifyImageSrc(img.getAttribute(ASSET_SRC_ATTR) ?? "");
        // Defensive: block-render only stamps the attribute on relative targets.
        if (classified.kind !== "asset") continue;
        const resolved = resolveDocPath(assets.currentDocPath, decodeAssetTarget(classified.relPath));
        img.setAttribute("data-dm-asset-path", resolved);
        const cache = assets.cache;
        if (cache !== undefined) {
          const lease = cache.acquire(resolved);
          leases.push(lease);
          if (lease.url !== null) {
            markAssetLoaded(img, lease.url);
            continue;
          }
          waits.push(
            lease.ready.then((url) => {
              if (generation !== mine) return;
              if (url === null) img.setAttribute("data-dm-asset-state", "failed");
              else markAssetLoaded(img, url);
            })
          );
          continue;
        }
        const fetchAsset = assets.fetchAsset;
        void (async () => {
          let blob: Blob | null = null;
          try {
            blob = await fetchAsset(resolved);
          } catch {
            blob = null;
          }
          if (generation !== mine) return;
          if (blob === null) {
            img.setAttribute("data-dm-asset-state", "failed");
            return;
          }
          let url: string;
          try {
            url = URL.createObjectURL(blob);
          } catch {
            img.setAttribute("data-dm-asset-state", "failed");
            return;
          }
          minted.push(url);
          markAssetLoaded(img, url);
        })();
      }
      // One view serves every mode, so nothing rebuilds this island when the
      // document refreshes and the bytes behind a path change in place: the
      // cache's refresh re-acquires (pm-image.ts does the same).
      if (unsubscribeRefresh === null && assets.cache?.onRefresh !== undefined) {
        unsubscribeRefresh = assets.cache.onRefresh(() => {
          if (current !== null && generation !== -1) hydrate(current, true);
        });
      }
    }
    // A refresh keeps the old picture (and its lease, so the cache does not
    // revoke a URL still on screen) until the fresh bytes land, as pm-image.ts
    // does; new content has nothing of the old on screen.
    if (refresh && waits.length > 0) {
      void Promise.allSettled(waits).then(() => letGo(previousLeases, previousMinted));
    } else {
      letGo(previousLeases, previousMinted);
    }
  };

  const release = (): void => {
    generation = -1;
    current = null;
    unsubscribeRefresh?.();
    unsubscribeRefresh = null;
    letGo(leases, minted);
    leases = [];
    minted = [];
  };

  return { hydrate, release };
}

/** Read opaqueBlock attrs defensively — a node constructed without the usual attrs must still render locked. */
function readIslandAttrs(node: PMNode): { rawText: string; kind: string; sourceFrom: number } {
  const { rawText, kind, sourceFrom } = node.attrs as {
    rawText?: unknown;
    kind?: unknown;
    sourceFrom?: unknown;
  };
  return {
    rawText: typeof rawText === "string" ? rawText : "",
    kind: typeof kind === "string" ? kind : "opaque",
    sourceFrom: typeof sourceFrom === "number" ? sourceFrom : 0,
  };
}

function createIslandNodeView(
  node: PMNode,
  options: IslandOptions,
  decorations: readonly Decoration[] = [],
  editor?: Editor
): PMNodeView {
  const { rawText, kind, sourceFrom } = readIslandAttrs(node);
  const label = kindLabel(kind);
  const services = servicesOf(options, editor);
  const images = createIslandImages(services);
  // #1460 U4: images and references, after the paint (the reference upgrade
  // moves children, so suggestion spans and focus marks ride along). Each is
  // an enhancement, never a reason the island fails to draw.
  const hydrate = (target: HTMLElement): void => {
    try {
      images.hydrate(target);
    } catch (err) {
      console.error("[pm-islands] image hydration threw; images left as alt text.", err);
    }
    try {
      hydrateIslandDocRefs(target, services.docRefResolver(), services.docRefFromPath());
    } catch (err) {
      console.error("[pm-islands] document-reference hydration threw; references left as text.", err);
    }
  };

  const wrapper = document.createElement("div");
  // Set the attribute directly rather than the `.contentEditable` IDL
  // property — jsdom's reflection of that property back onto the attribute
  // is unreliable, and the attribute is what both CSS and assistive tech
  // (and our own tests) actually observe.
  wrapper.setAttribute("contenteditable", "false");
  wrapper.className = "pm-island";
  wrapper.dataset.kind = kind;
  wrapper.tabIndex = -1;

  // Explain the locked projection before someone attempts to type. This is
  // chrome only: rawText and the preservation/serialization paths stay verbatim.
  const notice = document.createElement("p");
  notice.className = "pm-island-notice mb-2 rounded bg-zinc-100 px-2 py-1 text-xs text-zinc-600";
  wrapper.appendChild(notice);

  // #1172: the suggestion and focused-anchor cues a table island's node
  // decorations carry (pm-island-paint.ts). A changed paint re-renders the
  // content from rawText and paints that, so a cue never stacks on a stale one.
  let paint = islandPaintOf(decorations);
  const isReading = (): boolean => options.readingGate?.get() === true;
  // #1460 U4: which mode the content was rendered for — Read renders every
  // kind, Edit and Suggest only the markdown-renderable ones.
  let renderedReading = isReading();
  const render = (): HTMLElement => {
    renderedReading = isReading();
    const fresh = buildIslandContent(rawText, kind, sourceFrom, renderedReading);
    paintIslandContent(fresh, paint);
    hydrate(fresh);
    return fresh;
  };
  let content = render();
  wrapper.appendChild(content);
  const rerender = (): void => {
    const fresh = render();
    content.replaceWith(fresh);
    content = fresh;
  };
  // A markdown-renderable kind draws the same in every mode, so only the
  // others need a fresh render when the mode crosses Read.
  const modeStale = (): boolean => !MARKDOWN_RENDERABLE_KINDS.has(kind) && renderedReading !== isReading();

  const button = document.createElement("button");
  button.type = "button";
  // The app's shared small secondary button (paper fill, divider edge, ink-700
  // label) so the action reads as a control rather than bare browser chrome
  // (#772). Safe to set here: this button is our own node-view DOM, not a
  // PM-managed contenteditable node.
  button.className =
    "pm-island-edit-btn rounded-lg border border-zinc-300 bg-white px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500";
  button.textContent = "Edit in code view";
  button.setAttribute("aria-label", `Edit in code view: ${label}`);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    options.onEditInCodeView?.(sourceFrom, kind, rawText);
  });

  // #1187: the button and notice follow the viewer's code-view rights, live.
  // Only our own chrome changes here (ignoreMutation below), never rawText.
  const applyCodeEdit = (): void => {
    // #1460 U4: entering or leaving Read re-renders the content for the mode.
    if (modeStale()) rerender();
    // #1460 U4 (P9): Read shows the block, not the editing chrome.
    if (isReading()) {
      wrapper.setAttribute("aria-label", label);
      wrapper.dataset.reading = "true";
      notice.remove();
      button.remove();
      return;
    }
    delete wrapper.dataset.reading;
    if (notice.parentNode !== wrapper) wrapper.insertBefore(notice, wrapper.firstChild);
    const canEdit = options.codeEditGate?.get() ?? true;
    wrapper.setAttribute("aria-label", canEdit ? `${label} — source-only; edit in code view` : `${label} — source-only`);
    if (canEdit) {
      // Issue #1179: a code block (fenced or indented) says so, so an indented
      // block that now renders as code is labelled as code rather than "content".
      notice.textContent =
        kind === "FencedCode" || kind === "CodeBlock"
          ? "Source-only code block. Edit this block in code view."
          : "Source-only content. Edit this block in code view.";
      if (button.parentNode !== wrapper) wrapper.appendChild(button);
    } else {
      notice.textContent =
        kind === "Table" && redlinableTableAt(rawText, leadingSpaceLength(rawText)) !== null
          ? TABLE_REDLINE_NOTICE
          : islandLockedReason(kind, false);
      button.remove();
    }
  };
  applyCodeEdit();
  const unsubscribeCodeEdit = options.codeEditGate?.subscribe(applyCodeEdit);
  const unsubscribeReading = options.readingGate?.subscribe(applyCodeEdit);
  const unsubscribe = (): void => {
    unsubscribeCodeEdit?.();
    unsubscribeReading?.();
  };

  // #1460 U4: a link inside the island. Its mouse events reach ProseMirror
  // (see `stopEvent`), where the dmReferences plugin follows it on Read and
  // Suggest, or Edit with ⌘/Ctrl, and prevents the browser's own navigation.
  // In Edit a plain click on it follows nothing, as on a link in a paragraph,
  // so the browser must not navigate the tab away either. Only a pointer
  // click (`detail > 0`): a keyboard activation has no mouseup before it, and
  // dmReferences follows it on `click` in Read and Suggest, which a prevented
  // default would stop.
  const linkIn = (event: Event): Element | null => {
    const target = event.target;
    if (!(target instanceof Element)) return null;
    const anchor = target.closest("a[href]");
    return anchor !== null && content.contains(anchor) ? anchor : null;
  };
  wrapper.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.detail === 0 || linkIn(event) === null) return;
    if (options.readingGate?.get() === true) return;
    if (!event.metaKey && !event.ctrlKey) event.preventDefault();
  });

  return {
    dom: wrapper,
    // Same bytes: keep this view and repaint only when its cues changed. Any
    // other change is a fresh NodeView, as before.
    update: (next, nextDecorations) => {
      const attrs = readIslandAttrs(next);
      if (next.type !== node.type || attrs.rawText !== rawText || attrs.kind !== kind || attrs.sourceFrom !== sourceFrom) {
        return false;
      }
      const nextPaint = islandPaintOf(nextDecorations);
      if (nextPaint.key !== paint.key || modeStale()) {
        paint = nextPaint;
        rerender();
      }
      return true;
    },
    // Static content rendered from rawText — only ever replaced whole by
    // `update` above, never patched by PM — so any DOM mutation ProseMirror
    // observes here is ours and safe to ignore.
    ignoreMutation: () => true,
    // Swallow every event inside the island so ProseMirror never tries to
    // interpret a click/keypress here as a selection/edit gesture, except the
    // button's own activation, which needs to keep its native focus/keyboard
    // semantics (Tab, Enter, Space) so it stays reachable and operable.
    stopEvent: (event) => {
      if (event.target === button) return false;
      return !(LINK_MOUSE_EVENTS.has(event.type) && linkIn(event) !== null);
    },
    destroy: () => {
      unsubscribe();
      images.release();
    },
  };
}

/** The mouse events a link inside an island hands to ProseMirror's link following. */
const LINK_MOUSE_EVENTS: ReadonlySet<string> = new Set(["mousedown", "mouseup", "click"]);

/**
 * #1460 U4: re-hydrate the references of every mounted island whose content
 * was hydrated against another resolver or path. Islands PM keeps never
 * rebuild on the dmReferences refresh, so this is how a reference in one
 * lights up once the document list loads.
 */
function syncIslandDocRefs(view: EditorView, services: IslandServices): void {
  const resolver = services.docRefResolver();
  const fromPath = services.docRefFromPath();
  for (const el of Array.from(view.dom.querySelectorAll<HTMLElement>(".pm-island-content"))) {
    const stamp = docRefStamps.get(el);
    if (stamp === undefined || (stamp.resolver === resolver && stamp.fromPath === fromPath)) continue;
    try {
      hydrateIslandDocRefs(el, resolver, fromPath);
    } catch (err) {
      console.error("[pm-islands] document-reference hydration threw; references left as text.", err);
    }
  }
}

/** The attribute the ProseMirror root carries while the editor is in View (Read); styles.css scopes Read's typography to it. */
export const PM_READING_ATTR = "data-dm-reading";

/**
 * #1475: the block atom (an island, or any other leaf block) whose drawn DOM
 * holds DOM point `node`, as its position and size in `view`'s doc; null for a
 * point anywhere else. A pending block is not one here: pm-hydrate.ts puts a
 * point in its drawn text back on the byte it names once it is projected.
 *
 * `posAtDOM` resolves a point inside a leaf's drawn DOM to the leaf's START or
 * its END, by a heuristic over the point's siblings: a point in an island's
 * trailing text (the last cell of a table's last row, the last of several
 * paragraphs) reads as its end. So the atom is looked for on both sides of
 * that position, and only one whose drawn DOM holds the point counts.
 */
function blockAtomAtDom(view: EditorView, node: Node | null): { pos: number; size: number } | null {
  if (node === null || node === view.dom || !view.dom.contains(node)) return null;
  try {
    const pos = view.posAtDOM(node, 0, -1);
    const doc = view.state.doc;
    const after = doc.nodeAt(pos);
    const before = doc.resolve(pos).nodeBefore;
    const candidates: Array<{ pos: number; atom: PMNode | null }> = [
      { pos, atom: after },
      { pos: before === null ? -1 : pos - before.nodeSize, atom: before },
    ];
    for (const { pos: start, atom } of candidates) {
      if (atom === null || !atom.isBlock || !atom.isAtom || atom.type.name === "pendingBlock") continue;
      const dom = view.nodeDOM(start);
      if (dom instanceof Node && dom.contains(node)) return { pos: start, size: atom.nodeSize };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * #1475: in a READ-ONLY view, the selection between positions `anchor` and
 * `head` of `doc` when the live DOM selection's anchor or focus lies inside a
 * block atom's drawn content — an island, which Read draws like any other
 * block, so a reader's drag starts in one as readily as in a paragraph. Its
 * node view keeps the island's own events from ProseMirror, and
 * `TextSelection.between` would push such an endpoint (`posAtDOM` puts it on
 * the atom's edge) into the next textblock: the selection, and a copy of it,
 * would drop the island. Here the endpoint goes on the atom's OUTER edge —
 * before it for the range's start, after it for its end — and stays there, a
 * TextSelection endpoint outside inline content (which ProseMirror allows, and
 * warns about once). The other endpoint is normalized as `between` would.
 *
 * `map` takes a position of `view`'s current doc into `doc` (the identity
 * unless `doc` is a pending transaction's). Null — the caller's default
 * applies — in an editable view, for a collapsed DOM selection (a click in an
 * island selects nothing), and when neither endpoint is in an atom or both
 * are in the same one.
 */
export function readOnlyAtomEdgeSelection(
  view: EditorView,
  doc: PMNode,
  anchor: number,
  head: number,
  map: (pos: number, assoc: -1 | 1) => number = (pos) => pos
): Selection | null {
  if (view.editable) return null;
  const sel = view.dom.ownerDocument.getSelection();
  if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const anchorAtom = blockAtomAtDom(view, sel.anchorNode);
  const headAtom = blockAtomAtDom(view, sel.focusNode);
  if (anchorAtom === null && headAtom === null) return null;
  if (anchorAtom !== null && headAtom !== null && anchorAtom.pos === headAtom.pos) return null;
  // The direction is the DOM's, where an endpoint inside an atom is still exact.
  const range = sel.getRangeAt(0);
  const forward = range.startContainer === sel.anchorNode && range.startOffset === sel.anchorOffset;
  const start = (atom: { pos: number }): number => map(atom.pos, 1);
  const end = (atom: { pos: number; size: number }): number => map(atom.pos + atom.size, -1);
  let a = anchorAtom === null ? anchor : forward ? start(anchorAtom) : end(anchorAtom);
  let h = headAtom === null ? head : forward ? end(headAtom) : start(headAtom);
  try {
    const normal = TextSelection.between(doc.resolve(a), doc.resolve(h));
    if (anchorAtom === null) a = normal.anchor;
    if (headAtom === null) h = normal.head;
    if (forward ? a >= h : a <= h) return null;
    return new TextSelection(doc.resolve(a), doc.resolve(h));
  } catch {
    return null;
  }
}

/**
 * #1460 U4: the root's Read marker, from the live reading gate. ProseMirror
 * recomputes `attributes` on every view update (the mode transaction
 * pm-editor.tsx dispatches), and a gate change re-applies them directly; the
 * root is the one element a foreign attribute is safe on. Also catches up the
 * islands' references after a resolver or path change.
 */
function islandViewPlugin(options: IslandOptions, editor: Editor | undefined): Plugin {
  const services = servicesOf(options, editor);
  return new Plugin({
    key: new PluginKey("opaqueBlockReading"),
    props: {
      attributes: (): Record<string, string> =>
        options.readingGate?.get() === true ? { [PM_READING_ATTR]: "true" } : {},
      // #1475: a read-only drag that starts or ends inside an island keeps it.
      createSelectionBetween: (view, $anchor, $head) =>
        readOnlyAtomEdgeSelection(view, view.state.doc, $anchor.pos, $head.pos),
    },
    view: (view) => {
      let resolver = services.docRefResolver();
      let fromPath = services.docRefFromPath();
      const unsubscribe = options.readingGate?.subscribe(() => {
        if (!view.isDestroyed) view.setProps({});
      });
      return {
        update: (updated) => {
          const nextResolver = services.docRefResolver();
          const nextPath = services.docRefFromPath();
          if (nextResolver === resolver && nextPath === fromPath) return;
          resolver = nextResolver;
          fromPath = nextPath;
          syncIslandDocRefs(updated, services);
        },
        destroy: () => unsubscribe?.(),
      };
    },
  });
}

/**
 * opaqueBlock re-created with a locked NodeView + configurable
 * onEditInCodeView callback. Same node name/attrs/group as OpaqueBlock (only
 * the view differs), so it's a drop-in replacement wherever OpaqueBlock is
 * used in an extensions list.
 */
export const OpaqueBlockWithView = OpaqueBlock.extend<IslandOptions>({
  addOptions() {
    return {
      onEditInCodeView: undefined,
      codeEditGate: undefined,
      readingGate: undefined,
      getAssets: undefined,
      getDocRefResolver: undefined,
      getDocRefFromPath: undefined,
    };
  },

  addNodeView() {
    return (props: NodeViewRendererProps) =>
      createIslandNodeView(props.node, this.options, props.decorations, props.editor);
  },

  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), islandViewPlugin(this.options, this.editor)];
  },
});

/** Node-identity-based multiset entry for the preservation guard. */
interface IslandEntry {
  pos: number;
  node: PMNode;
}

function collectIslands(doc: PMNode): IslandEntry[] {
  const islands: IslandEntry[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "opaqueBlock") {
      islands.push({ pos, node });
    }
  });
  return islands;
}

/** Clamp `pos` into `doc`'s valid range and resolve it to the nearest top-level (depth 0) insertion point. */
function toTopLevelInsertPos(doc: PMNode, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, doc.content.size));
  const resolved = doc.resolve(clamped);
  if (resolved.depth === 0) {
    return clamped;
  }
  // Landed inside some other top-level node's subtree (e.g. a surviving
  // paragraph) — islands are always top-level blocks, so reinsert immediately
  // before that node rather than splicing into its content.
  return resolved.before(1);
}

/**
 * ProseMirror plugin: after any transaction that removes one or more
 * opaqueBlock nodes present in the prior doc, reinsert them at (an
 * approximation of) their original position. This is what makes sweeping
 * destructive edits — cross-boundary selection deletes, Select-All + Delete —
 * preserve islands instead of deleting them: the LOCKED product decision is
 * "preserved, not blocked", so there is no confirmation modal here, just
 * silent reinsertion.
 */
function opaqueBlockPreservationPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey("opaqueBlockPreservation"),
    appendTransaction(transactions, oldState, newState) {
      // A programmatic whole-doc replacement (e.g. re-parsing a changed
      // `source` prop) legitimately drops/changes islands as part of
      // projecting NEW content — that's not a user edit "deleting" an
      // island, so the guard must stand down entirely rather than
      // resurrecting stale islands from the doc being replaced.
      if (transactions.some((tr) => tr.getMeta(ISLAND_GUARD_BYPASS) === true)) {
        return null;
      }

      if (!transactions.some((tr) => tr.docChanged)) {
        return null;
      }

      const oldIslands = collectIslands(oldState.doc);
      if (oldIslands.length === 0) {
        return null;
      }

      const newIslands = collectIslands(newState.doc).map((entry) => entry.node);
      const consumed = new Array<boolean>(newIslands.length).fill(false);

      // Multiset matching by node.eq: walk old islands in ascending
      // (document) order, consuming one matching new island per old island so
      // duplicate islands (e.g. two identical tables) are each accounted for
      // separately instead of one old island matching twice.
      const missing: IslandEntry[] = [];
      for (const old of oldIslands) {
        const matchIndex = newIslands.findIndex((node, i) => !consumed[i] && node.eq(old.node));
        if (matchIndex === -1) {
          missing.push(old);
        } else {
          consumed[matchIndex] = true;
        }
      }

      if (missing.length === 0) {
        return null;
      }

      // Combined mapping across every transaction in this dispatch, so a
      // missing island's OLD position can be projected into newState.doc's
      // coordinate space.
      const combined = new Mapping();
      for (const tr of transactions) {
        combined.appendMapping(tr.mapping);
      }

      const tr = newState.tr;
      for (const { pos, node } of missing) {
        const mappedThroughEdits = combined.map(pos, -1);
        // Re-map through this tr's OWN mapping too: earlier reinsertions in
        // this same loop shift the doc, and tr.mapping accumulates as we call
        // tr.insert below. Bias +1 here (unlike the -1 above) so that when
        // this island's mapped position coincides with one just reinserted,
        // it lands AFTER that sibling rather than before it — otherwise every
        // island collapsing onto the same target position (e.g. the sole
        // surviving empty paragraph after Select-All + Delete) would keep
        // inserting before its predecessor and come out in reverse order.
        const mappedThroughOwnInserts = tr.mapping.map(mappedThroughEdits, 1);
        const insertAt = toTopLevelInsertPos(tr.doc, mappedThroughOwnInserts);
        tr.insert(insertAt, node);
      }
      return tr;
    },
  });
}

const IslandGuardExtension: AnyExtension = Extension.create({
  name: "opaqueBlockPreservationGuard",
  addProseMirrorPlugins() {
    // #1458: a join that would pull a chip or formatting into a code block is
    // refused, as an island's deletion is undone here. #1459: the document's
    // frontmatter atom stays its first child, unchanged (pm-frontmatter.ts).
    return [opaqueBlockPreservationPlugin(), codeBlockJoinGuard(ISLAND_GUARD_BYPASS), frontmatterGuard(ISLAND_GUARD_BYPASS)];
  },
});

/**
 * The two extensions a live (DOM-backed) PmEditor needs on top of the
 * headless pm-schema.ts pieces: OpaqueBlockWithView (replaces plain
 * OpaqueBlock) and the preservation guard. Kept as a pair here rather than
 * folded into pm-schema.ts's pmExtensions() so buildPmSchema() stays fully
 * headless (no DOM, no NodeView) for the parser/serializer and their tests.
 */
export function islandExtensions(options: IslandOptions): AnyExtension[] {
  return [OpaqueBlockWithView.configure(options), IslandGuardExtension];
}
