// Issue #170 part 1: the live NodeView for the `image` PM node — the thing
// that actually paints a picture in Editing/Suggesting instead of the raw
// `![alt](shots/foo.png)` bytes a locked opaque island used to show.
//
// Mirrors pm-marker-chips.ts's structure (a headless node in pm-schema.ts,
// re-created here with a view, swapped into the extensions list by
// pm-editor.tsx), and mirrors DmImage's hydration for the
// asset resolution itself: classify the src, resolve a document-relative
// target against the current doc, fetch it through the SAME `AssetFetcher`
// closure every other surface uses, and swap in an object URL. There is no
// fourth src policy here — see `resolvePassthrough`.
//
// Read-only content, deliberately: no drag-resize, no upload, no alt editing.
// The node is an atom whose `rawText` is the verbatim source span, so nothing
// in this file can make what is displayed disagree with what serializes.
import type { AnyExtension, NodeViewRendererProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView as PMNodeView } from "@tiptap/pm/view";

import {
  classifyImageSrc,
  DATA_IMAGE_RE,
  decodeAssetTarget,
  hasUrlScheme,
  resolveDocPath,
  type AssetFetcher,
} from "../../ui/doc-links";
import { ImageNode } from "./pm-schema";
import type { AssetLease, DocAssetCache } from "../../workspaces/asset-cache";

/**
 * Everything the NodeView needs to turn a document-relative image target into
 * displayable bytes — structurally the same pair `DocAssetContextValue`
 * (markdown-view.tsx) carries, so document-view.tsx can hand its one
 * memoized `docAssets` value to both.
 * Declared locally rather than imported from markdown-view.tsx so this module
 * stays free of React and of the react-markdown pipeline.
 */
export interface PmImageAssets {
  /** Workspace-relative POSIX path of the document in the editor. */
  currentDocPath: string;
  /** Fetch one workspace-relative asset; resolves null on any failure. */
  fetchAsset: AssetFetcher;
  /** Issue #512: the open document's shared object-URL cache. When present,
   *  this view leases its URL (synchronously when another surface already
   *  holds the image) and releases it on destroy; the cache owns revocation. */
  cache?: DocAssetCache;
}

export interface ImageNodeViewOptions {
  /**
   * Read the CURRENT asset config, or null when this surface can't fetch
   * assets at all. A getter (not a value) because document-view.tsx's
   * `docAssets` is memoized on `[assetDocPath, assetFetcher]` and legitimately
   * churns while the editor stays mounted — pm-editor.tsx routes it through a
   * ref, like `onMarkerClick`, never construction-time like `capture`.
   */
  getAssets?: () => PmImageAssets | null;
}

/**
 * Longest label a placeholder will print for a target it could not load.
 * Only a `data:` URI ever gets near it — a workspace path's trailing segment
 * is a filename.
 */
const PLACEHOLDER_LABEL_MAX_CHARS = 48;

/**
 * Trailing path segment, for the "we couldn't load this" placeholder —
 * mirrors markdown-view.tsx's `assetFilename`, plus a length cap that file
 * doesn't need.
 *
 * The cap is not cosmetic tidying. A REFUSED passthrough src reaches this
 * function whole (`isRenderablePassthrough` said no, so there is no path to
 * take a segment of), and the src that is refused most often is a `data:`
 * URI — whose "trailing segment" after splitting on `/` is its entire base64
 * payload. Printing that verbatim dumps the whole encoded image into the
 * paragraph as text. The read surfaces never hit this: a refused src there is
 * blanked by `defaultUrlTransform` into `<img src="">`, so nothing is
 * printed at all.
 */
function assetFilename(p: string): string {
  const seg = p.split("/").pop();
  const label = seg === undefined || seg === "" ? p : seg;
  return label.length > PLACEHOLDER_LABEL_MAX_CHARS
    ? `${label.slice(0, PLACEHOLDER_LABEL_MAX_CHARS - 1)}…`
    : label;
}

/** Read image attrs defensively — a node constructed without the usual attrs must still render something honest. */
function readImageAttrs(node: PMNode): { src: string; alt: string; title: string | null } {
  const { src, alt, title } = node.attrs as { src?: unknown; alt?: unknown; title?: unknown };
  return {
    src: typeof src === "string" ? src : "",
    alt: typeof alt === "string" ? alt : "",
    title: typeof title === "string" ? title : null,
  };
}

/**
 * Whether a `classifyImageSrc` "passthrough" src may be emitted as a live
 * `<img src>` here, and NOT ONE CHARACTER WIDER than the read surfaces allow.
 *
 * `classifyImageSrc` answers "is this a workspace asset path?", not "is this
 * safe to load"; on the react-markdown surfaces the second question is
 * answered downstream by `defaultUrlTransform` (which blanks every scheme
 * outside http/https/mailto/irc/xmpp) plus `dmUrlTransform`'s single narrow
 * exception for RASTER `data:` URIs. This NodeView builds DOM directly, so it
 * has no `urlTransform` in front of it and has to make the same decision
 * itself — hence the shared `DATA_IMAGE_RE` rather than a second copy.
 *
 * What passes: root-absolute and protocol-relative paths (`/help/x.png`,
 * `//cdn/x.png`), http(s), and a raster `data:` URI. What does not: every
 * other scheme — `data:image/svg+xml` above all, which `dmUrlTransform`
 * deliberately refuses, and which must not become renderable merely because a
 * document was opened in Editing rather than Viewing.
 */
function isRenderablePassthrough(src: string): boolean {
  const trimmed = src.trim();
  if (trimmed === "") return false;
  if (trimmed.startsWith("/")) return true; // covers "//host/x" too
  if (!hasUrlScheme(trimmed)) return false; // unreachable: classified as an asset
  if (/^https?:/i.test(trimmed)) return true;
  return DATA_IMAGE_RE.test(trimmed);
}

/** Placeholder states, exposed as `data-dm-asset-state` exactly like markdown-view.tsx's `AssetPlaceholder` so tests and QA read one vocabulary across surfaces. */
type PlaceholderState = "loading" | "failed" | "unavailable";

function buildPlaceholder(alt: string, filename: string, state: PlaceholderState): HTMLElement {
  const span = document.createElement("span");
  span.className = "dm-asset-placeholder";
  span.setAttribute("data-dm-asset-placeholder", "");
  span.setAttribute("data-dm-asset-state", state);
  if (alt !== "") {
    const altSpan = document.createElement("span");
    altSpan.className = "dm-asset-alt";
    altSpan.textContent = alt;
    span.appendChild(altSpan);
  }
  if (state !== "loading") {
    const nameSpan = document.createElement("span");
    nameSpan.className = "dm-asset-filename";
    nameSpan.textContent = filename;
    span.appendChild(nameSpan);
  }
  return span;
}

function buildImg(src: string, alt: string, title: string | null): HTMLImageElement {
  const img = document.createElement("img");
  img.setAttribute("src", src);
  img.setAttribute("alt", alt);
  if (title !== null && title !== "") img.setAttribute("title", title);
  img.classList.add("dm-asset-image");
  return img;
}

/**
 * In-flight fetches, keyed by resolved workspace path — per editor instance
 * (Tiptap `addStorage`), and holding ONLY promises that have not settled yet.
 *
 * Why this exists: a NodeView is constructed once when the editor's view is
 * built and again when `EditorContent` re-mounts that view into the real
 * container, so every image was requested twice on mount. Coalescing the
 * two into one promise fixes that without caching BYTES — the entry is
 * deleted the moment the fetch settles, so a later re-render (after a save,
 * after an adopt) always re-reads through the fetcher and can never paint
 * stale image data. Each NodeView still mints and revokes its OWN object URL
 * from the shared blob, so no lifetime is shared either.
 *
 * Issue #512: that is the NO-cache path only (surfaces that pass no
 * `PmImageAssets.cache`). The document view passes its per-document cache,
 * which does keep URLs for the document's lifetime — an asset replaced on
 * disk under the same path shows its new bytes on the next document open.
 */
type InFlightAssets = Map<string, Promise<Blob | null>>;

function fetchCoalesced(inFlight: InFlightAssets, path: string, fetchAsset: AssetFetcher): Promise<Blob | null> {
  const existing = inFlight.get(path);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    try {
      return await fetchAsset(path);
    } catch {
      return null;
    } finally {
      inFlight.delete(path);
    }
  })();
  inFlight.set(path, pending);
  return pending;
}

function createImageNodeView(
  node: PMNode,
  options: ImageNodeViewOptions,
  inFlight: InFlightAssets
): PMNodeView {
  const { src, alt, title } = readImageAttrs(node);

  const wrapper = document.createElement("span");
  // Attribute (not the `.contentEditable` IDL property) for the same reason
  // as pm-islands.ts/pm-marker-chips.ts: jsdom's reflection back onto the
  // attribute is unreliable, and the attribute is what CSS, assistive tech
  // and our own tests actually observe.
  wrapper.setAttribute("contenteditable", "false");
  wrapper.className = "dm-pm-image";
  wrapper.setAttribute("data-dm-image", "");
  wrapper.setAttribute("data-dm-image-src", src);
  if (alt !== "") wrapper.setAttribute("aria-label", alt);

  const classified = classifyImageSrc(src);
  const assets = classified.kind === "asset" ? options.getAssets?.() ?? null : null;
  // Same CLASSIFY FIRST, DECODE SECOND order every other resolve site keeps —
  // see `decodeAssetTarget`'s doc comment for why reversing it would turn
  // `https%3A//evil.example/x.png` into a live remote request.
  const resolvedPath =
    classified.kind === "asset" && assets !== null
      ? resolveDocPath(assets.currentDocPath, decodeAssetTarget(classified.relPath))
      : null;

  /** Object URL this view minted, revoked in `destroy()`. */
  let mintedUrl: string | null = null;
  /** Issue #512: the cache lease this view holds instead, released in `destroy()`. */
  let cacheLease: AssetLease | null = null;
  let destroyed = false;
  /** #1460 U4: the cache refresh subscription, dropped in `destroy()`. */
  let unsubscribeRefresh: (() => void) | null = null;

  const replaceContent = (child: HTMLElement): void => {
    if (destroyed) return;
    wrapper.textContent = "";
    wrapper.appendChild(child);
  };

  if (classified.kind === "passthrough") {
    replaceContent(
      isRenderablePassthrough(src)
        ? buildImg(src, alt, title)
        : // A scheme the read surfaces refuse (`data:image/svg+xml`, `mailto:`,
          // anything exotic). Honest placeholder, never a live request.
          buildPlaceholder(alt, assetFilename(src), "failed")
    );
  } else if (assets === null || resolvedPath === null) {
    // No fetcher on this surface: alt text and the filename, never a bare
    // relative `<img src>` (that fires a same-origin request against the SPA
    // route and paints a broken image — see DmImage).
    replaceContent(buildPlaceholder(alt, assetFilename(decodeAssetTarget(classified.relPath)), "unavailable"));
  } else if (assets.cache !== undefined) {
    // Issue #512: lease from the document's cache instead of minting a URL.
    const cache = assets.cache;
    const showLoaded = (url: string): void => {
      const img = buildImg(url, alt, title);
      img.setAttribute("data-dm-asset-path", resolvedPath);
      img.setAttribute("data-dm-asset-state", "loaded");
      replaceContent(img);
    };
    const acquire = (refresh: boolean): void => {
      const previous = cacheLease;
      const lease = cache.acquire(resolvedPath);
      cacheLease = lease;
      if (lease.url !== null) {
        showLoaded(lease.url);
        previous?.release();
        return;
      }
      // A refresh keeps the old picture up until the fresh bytes land.
      if (!refresh) replaceContent(buildPlaceholder(alt, assetFilename(resolvedPath), "loading"));
      void lease.ready.then((url) => {
        // Superseded (a later refresh) or destroyed mid-fetch: the lease this
        // one replaced is still ours to let go of.
        if (destroyed || cacheLease !== lease) {
          previous?.release();
          return;
        }
        if (url === null) replaceContent(buildPlaceholder(alt, assetFilename(resolvedPath), "failed"));
        else showLoaded(url);
        previous?.release();
      });
    };
    acquire(false);
    // #1460 U4: one view serves every mode, so nothing remounts this image
    // after the document refreshes — and the bytes behind its path may have
    // been rewritten in place (F3). The refresh re-acquires (the stale entry
    // reads fresh bytes); without one, the lease is kept, as #512 wants.
    unsubscribeRefresh = cache.onRefresh?.(() => {
      if (!destroyed) acquire(true);
    }) ?? null;
  } else {
    replaceContent(buildPlaceholder(alt, assetFilename(resolvedPath), "loading"));
    const fetchAsset = assets.fetchAsset;
    void (async () => {
      // `fetchCoalesced` already absorbs a throwing fetcher into `null`.
      const blob = await fetchCoalesced(inFlight, resolvedPath, fetchAsset);
      if (destroyed) return;
      if (blob === null) {
        replaceContent(buildPlaceholder(alt, assetFilename(resolvedPath), "failed"));
        return;
      }
      let url: string;
      try {
        url = URL.createObjectURL(blob);
      } catch {
        // A platform without object URLs (some test/embedding environments)
        // is a fetch failure by another name.
        replaceContent(buildPlaceholder(alt, assetFilename(resolvedPath), "failed"));
        return;
      }
      // Defence in depth: there is no await between the check above and here,
      // so this cannot fire today — it exists so that adding one later cannot
      // leak a URL `destroy()` already ran too early to revoke.
      if (destroyed) {
        URL.revokeObjectURL(url);
        return;
      }
      mintedUrl = url;
      const img = buildImg(url, alt, title);
      img.setAttribute("data-dm-asset-path", resolvedPath);
      img.setAttribute("data-dm-asset-state", "loaded");
      replaceContent(img);
    })();
  }

  return {
    dom: wrapper,
    // Load-bearing, not boilerplate: the async swap above mutates this DOM
    // after ProseMirror has adopted it. Without this, PM would try to re-read
    // the node's content from the mutated DOM.
    ignoreMutation: () => true,
    // One atomic, non-editable unit: swallow every event so PM never reads a
    // click inside it as a selection gesture. Deletion still works — it is
    // driven by the SURROUNDING selection/backspace logic acting on the atom.
    stopEvent: () => true,
    destroy: () => {
      destroyed = true;
      if (mintedUrl !== null) {
        URL.revokeObjectURL(mintedUrl);
        mintedUrl = null;
      }
      unsubscribeRefresh?.();
      unsubscribeRefresh = null;
      cacheLease?.release();
      cacheLease = null;
    },
  };
}

/**
 * `image` re-created with the asset-resolving NodeView. Same node name/attrs/
 * group as pm-schema.ts's headless `ImageNode` (only the view differs), so
 * it's a drop-in replacement wherever that is used in an extensions list —
 * exactly like pm-islands.ts's OpaqueBlockWithView and pm-marker-chips.ts's
 * MarkerChipWithView.
 */
export const ImageNodeWithView = ImageNode.extend<ImageNodeViewOptions, { inFlight: InFlightAssets }>({
  addOptions() {
    return { getAssets: undefined };
  },

  addStorage() {
    return { inFlight: new Map<string, Promise<Blob | null>>() };
  },

  addNodeView() {
    return (props: NodeViewRendererProps) =>
      createImageNodeView(props.node, this.options, this.storage.inFlight);
  },
});

/** The single extension a live (DOM-backed) PmEditor needs on top of the headless `image` node. */
export function imageExtensions(options: ImageNodeViewOptions): AnyExtension[] {
  return [ImageNodeWithView.configure(options)];
}
