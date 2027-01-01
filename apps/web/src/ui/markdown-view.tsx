// Markdown render surface for WEB-003.
//
// ProseMarkdown renders document content as React elements via react-markdown +
// remark. Key invariants:
//
// 1. Marker spans are STRIPPED BEFORE THE PARSE (issue #208 — see
//    useStrippedSource below for the CommonMark HTML-block reason), and
//    skipHtml={true} still drops every remaining html mdast node (degraded
//    marker-shaped spans, any other HTML in `content`). No HTML markup ever
//    becomes a live element.
//    NOT an invariant, and never was: marker syntax the author put inside a
//    CODE SPAN OR FENCE is CODE, not html — markdown renders those bytes as
//    visible text on this surface exactly as it does on GitHub, and
//    `architecture/reference/marker-format.md` relies on that to show the
//    envelope at all. The strip is scoped to html nodes for the same reason
//    (`ui/markdown-strip.ts`).
// 2. No rehype-raw, no dangerouslySetInnerHTML — no path for raw HTML execution.
// 3. rehypeSourcePos rehype plugin — block elements receive `data-sourcepos`
//    carrying start/end position data (line:col:offset format) so WEB-006 can
//    map text selections to marker anchors later. This story writes the
//    positions; it does not consume them.
//
// LINK NAV: DmLink intercepts react-markdown's anchor renders.
//   - External links (http:, https:, mailto:, //, …) → target="_blank" rel="noopener noreferrer".
//   - Internal .md links + DocLinkContext present → onClick navigates in-app.
//   - Internal .md links with no context / other links → plain <a>.
//   DocLinkContext is provided by document-view.tsx for the read surface; the
//   editor (rich-editor.tsx) does not provide it, so DmLink degrades gracefully.

import type {
  JSX,
  ReactNode,
  AnchorHTMLAttributes,
  HTMLAttributes,
  ImgHTMLAttributes,
  MouseEvent as ReactMouseEvent,
} from "react";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import type { Components, ExtraProps } from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import rehypeSlug from "rehype-slug";
import type { Root, Element } from "hast";
import type { Plugin, PluggableList } from "unified";
import { visit } from "unist-util-visit";
import type { StrippedMarkerMap } from "@draftmesh/engine/docs/strip-markers";
import { stripMarkersForRender } from "./markdown-strip";
import {
  classifyHref,
  classifyImageSrc,
  DATA_IMAGE_RE,
  decodeAssetTarget,
  docRefHref,
  resolveDocPath,
} from "./doc-links";
import type { AssetFetcher } from "./doc-links";
import type { DocAssetCache } from "../workspaces/asset-cache";
import remarkDmReferences from "./remark-dm-references";
import { defaultRepoForMarkdown, type DocRefResolver } from "../workspaces/doc-ref-resolver";

export type { AssetFetcher } from "./doc-links";

// ---------------------------------------------------------------------------
// DocLinkContext — navigation context consumed by DmLink
// ---------------------------------------------------------------------------

/**
 * Context carried by the document read surface so DmLink can trigger in-app
 * navigation. Provided by document-view.tsx around the prose container.
 * When null (no provider — e.g. inside rich-editor.tsx), DmLink degrades to
 * plain anchor rendering.
 */
export interface DocLinkContextValue {
  /** Workspace id of the currently-open document. */
  ws: string;
  /** Workspace-relative POSIX path of the currently-open document. */
  currentPath: string;
  /** Called when the user clicks an internal .md link. */
  onNavigate: (ws: string, path: string, fragment?: string) => void;
}

export const DocLinkContext = createContext<DocLinkContextValue | null>(null);

// ---------------------------------------------------------------------------
// DocRefContext — autodetected document references (issue #883, spec D2)
// ---------------------------------------------------------------------------

/**
 * What a rendered `span[data-dm-docref]` (emitted by `remarkDmReferences`)
 * needs to decide whether it is a link: the workspace's document list, as a
 * resolver, and the path of the document it appears in. Provided by
 * document-view.tsx around the article and the comments panel. With no
 * provider, or a null resolver (the list is not loaded), every reference
 * renders as plain text — a reference is a link only when its target is
 * listed.
 */
export interface DocRefContextValue {
  resolver: DocRefResolver | null;
  fromDocPath: string | null;
}

export const DocRefContext = createContext<DocRefContextValue | null>(null);

/**
 * The ↗ that marks a link leaving the app. One definition for every surface
 * that draws it: `DmLink` (React) and, through `DmLink`, the static View
 * widgets (`editor/block-render.ts`).
 *
 * `textless` draws the same arrow as an inline SVG with NO text node. The
 * View surface needs it: its rendered text is matched against document
 * source — suggestion spans (`pm/suggestion-spans.ts` collects every Text node)
 * and selection anchoring — so a literal "↗" after `o/r#12` would make a
 * suggestion anchored on "#12 today" find nothing. The SVG colours through
 * `style` (never a presentation attribute — see AGENTS.md "UI &
 * sanitization").
 */
export function ExternalLinkGlyph(props: { textless?: boolean } = {}): JSX.Element {
  if (props.textless === true) {
    return (
      <span aria-hidden="true" className="dm-external-icon">
        <svg
          viewBox="0 0 10 10"
          width="0.75em"
          height="0.75em"
          focusable="false"
          style={{ stroke: "currentColor", fill: "none", strokeWidth: 1.4, strokeLinecap: "round" }}
        >
          <path d="M2.5 7.5 7.5 2.5M3.5 2.5h4v4" />
        </svg>
      </span>
    );
  }
  return (
    <span aria-hidden="true" className="dm-external-icon">
      ↗
    </span>
  );
}

/** Spec D4 — the default repository for bare `#123`, from the markdown being
 *  rendered (frontmatter `repository:`, else its one github.com repo). */
function useDefaultRepo(markdown: string): { owner: string; repo: string } | null {
  return useMemo(() => {
    try {
      return defaultRepoForMarkdown(markdown);
    } catch {
      return null; // an enhancement — never a reason not to render
    }
  }, [markdown]);
}

// ---------------------------------------------------------------------------
// DmLink — react-markdown `a` renderer with in-app navigation
// ---------------------------------------------------------------------------

/**
 * react-markdown anchor component. Classifies every href:
 *   - External (URL scheme or protocol-relative) → <a target="_blank" rel="noopener noreferrer">.
 *   - Internal .md path + DocLinkContext present → plain left-click navigates in-app;
 *     modifier-clicks fall through to default browser behaviour.
 *   - Anything else → plain <a> (no target, no interception).
 */
export function DmLink(
  props: AnchorHTMLAttributes<HTMLAnchorElement> & {
    node?: unknown;
    /** Issue #883: "textless" on surfaces whose text is matched against
     *  source (see {@link ExternalLinkGlyph}). Default: the text glyph. */
    externalGlyph?: "text" | "textless";
  }
): JSX.Element {
  const { href = "", children, node: _node, externalGlyph = "text", ...rest } = props;
  const ctx = useContext(DocLinkContext);
  const classified = classifyHref(href);

  // Issue #883 (G5): a same-origin DraftMesh deep link into the OPEN
  // workspace navigates in-app. Another workspace's link (whose `ws` this
  // surface cannot vouch for — see parseDeepLink's security note), or one
  // with no navigation context, keeps the external treatment: a new tab,
  // whose own boot validates it.
  if (classified.kind === "internal-deeplink" && ctx !== null && classified.ws === ctx.ws) {
    const ctxSnapshot = ctx;
    const { ws: linkWs, path: linkPath, fragment: linkFragment } = classified;
    function handleDeepLinkClick(e: ReactMouseEvent<HTMLAnchorElement>): void {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      ctxSnapshot.onNavigate(linkWs, linkPath, linkFragment);
    }
    return (
      <a href={href} onClick={handleDeepLinkClick} {...rest}>
        {children}
      </a>
    );
  }

  if (classified.kind === "external" || classified.kind === "internal-deeplink") {
    // Defence-in-depth: only open known-safe schemes in a new tab. react-markdown
    // already strips unsafe hrefs (javascript:, data:, …) before we see them, but
    // don't rely solely on the upstream sanitiser — a non-http(s)/mailto scheme
    // falls through to a plain anchor rather than a target="_blank" link.
    if (/^(https?|mailto):/i.test(href)) {
      // The ↗ glyph signals the link leaves the app (opens in a new browser
      // tab / mail client), distinguishing it from internal in-app navigation.
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
          {children}
          <ExternalLinkGlyph textless={externalGlyph === "textless"} />
        </a>
      );
    }
  }

  if (classified.kind === "internal" && ctx !== null) {
    // Capture the non-null ctx and resolved path in consts so TypeScript's
    // closure narrowing is satisfied and the handler doesn't re-read the
    // context ref on every call.
    const ctxSnapshot = ctx;
    const resolvedPath = resolveDocPath(ctxSnapshot.currentPath, classified.path);
    const fragment = classified.fragment;
    function handleClick(e: ReactMouseEvent<HTMLAnchorElement>): void {
      // Only intercept plain left-clicks — let modifier-clicks (new tab, etc.)
      // fall through to the browser's default behaviour.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      e.preventDefault();
      ctxSnapshot.onNavigate(ctxSnapshot.ws, resolvedPath, fragment);
    }
    return (
      <a href={href} onClick={handleClick} {...rest}>
        {children}
      </a>
    );
  }

  // "other" kind, or internal with no context → plain anchor.
  return (
    <a href={href} {...rest}>
      {children}
    </a>
  );
}

/**
 * Issue #883 — react-markdown `span` renderer. Only a `span[data-dm-docref]`
 * (an autodetected document reference from `remarkDmReferences`) is special:
 *   - resolved against the workspace list (DocRefContext) → rendered through
 *     `DmLink` with a root-relative internal href, so click, hover and the
 *     DocLinkContext navigation are the explicit-link code path;
 *   - unresolved, or no resolver → its text only: no element, no attribute.
 * Every other span passes through unchanged.
 */
export function DmSpan(props: HTMLAttributes<HTMLSpanElement> & { node?: unknown }): JSX.Element {
  const { node: _node, children, ...rest } = props;
  const ctx = useContext(DocRefContext);
  const attrs = rest as unknown as Record<string, unknown>;
  const token = attrs["data-dm-docref"];
  if (typeof token !== "string") return <span {...rest}>{children}</span>;
  const resolved = ctx?.resolver?.resolveDoc(ctx.fromDocPath ?? "", { path: token }) ?? null;
  if (resolved === null) return <>{children}</>;
  const fragment = attrs["data-dm-docref-fragment"];
  const sourcepos = attrs["data-sourcepos"];
  return (
    <DmLink
      href={docRefHref(resolved, typeof fragment === "string" ? fragment : undefined)}
      data-dm-autolink="doc"
      {...(typeof sourcepos === "string" ? { "data-sourcepos": sourcepos } : {})}
    >
      {children}
    </DmLink>
  );
}

// ---------------------------------------------------------------------------
// DocAssetContext + DmImage — workspace image assets (issue #73)
// ---------------------------------------------------------------------------

/**
 * Context carried by any surface that can fetch workspace image assets on the
 * viewer's behalf. Provided by document-view.tsx (authed daemon request),
 * the mobile reader, and the guest tree (token-scoped guest resource).
 *
 * An `<img>` can never carry the local host's bearer token, so a
 * document-relative image is fetched through this closure and swapped in as an
 * object URL — the same pattern `doc-export.ts` uses for downloads.
 *
 * WITH NO PROVIDER `DmImage` renders a placeholder (alt text + filename) and
 * fetches nothing. It must never fall back to a bare relative `<img src>`:
 * that fires a same-origin request against the SPA route, which today returns
 * the index HTML and paints a broken image.
 */
export interface DocAssetContextValue {
  /** Workspace-relative POSIX path of the document being rendered. */
  currentDocPath: string;
  /** Fetch one workspace-relative asset; resolves null on any failure. */
  fetchAsset: AssetFetcher;
  /** Issue #512: the open document's shared object-URL cache (document-view.
   *  tsx). When present, images lease their URL from it instead of fetching
   *  and minting their own; absent (guest, share, mobile), each image keeps
   *  its own fetch. */
  cache?: DocAssetCache;
}

export const DocAssetContext = createContext<DocAssetContextValue | null>(null);


/**
 * react-markdown's `defaultUrlTransform` blanks every non-`http(s)/mailto/irc/
 * xmpp` scheme, so a `data:` image src reaches the renderer as `""` and paints
 * a broken image. The static host's CSP already allows `img-src … data:`, so
 * this narrows the exception to exactly that: the `src` of an `img` element
 * whose value is a RASTER data URI. `data:image/svg+xml` is still deliberately
 * NOT allowed. Issue #168 widened the WORKSPACE ASSET class to `.svg` — those
 * are fetched through the AssetFetcher and rendered from a blob URL, and the
 * doors that serve them sandbox the response. An inline `data:` URI reaches
 * the renderer straight out of authored document text with no door in front
 * of it, so it keeps the narrower rule. Everything else (hrefs included)
 * keeps the default.
 */
export function dmUrlTransform(url: string, key: string, node: Readonly<Element>): string {
  if (key === "src" && node.tagName === "img" && DATA_IMAGE_RE.test(url)) return url;
  return defaultUrlTransform(url);
}

/** Trailing path segment, for the "we couldn't load this" placeholder. */
function assetFilename(p: string): string {
  const seg = p.split("/").pop();
  return seg === undefined || seg === "" ? p : seg;
}

/**
 * Placeholder for an image that is not (yet) displayable. Inline (`<span>`,
 * not a block) because a markdown image lives inside a paragraph.
 * `state` is exposed as a data attribute so tests and QA can tell
 * "still loading" from "there is no fetcher here" from "the fetch failed".
 */
function AssetPlaceholder(props: {
  alt: string;
  filename: string;
  state: "loading" | "failed" | "unavailable";
}): JSX.Element {
  return (
    <span
      className="dm-asset-placeholder"
      data-dm-asset-placeholder=""
      data-dm-asset-state={props.state}
    >
      {props.alt !== "" ? <span className="dm-asset-alt">{props.alt}</span> : null}
      {props.state === "loading" ? null : (
        <span className="dm-asset-filename">{props.filename}</span>
      )}
    </span>
  );
}

/**
 * react-markdown `img` renderer. Three cases (see `classifyImageSrc`):
 *   - passthrough (absolute URL, `data:` raster URI, protocol-relative,
 *     root-absolute `/help/…`, empty) → plain `<img>`, unchanged.
 *   - document-relative + DocAssetContext → resolve against the current doc,
 *     fetch, render the object URL; revoked on unmount and on src change.
 *   - document-relative, no context → placeholder. Never a bare relative src.
 */
export function DmImage(props: ImgHTMLAttributes<HTMLImageElement>): JSX.Element {
  const { src, alt, ...rest } = props;
  const rawSrc = typeof src === "string" ? src : "";
  const altText = typeof alt === "string" ? alt : "";
  const ctx = useContext(DocAssetContext);
  const classified = classifyImageSrc(rawSrc);
  // The authored target is a URI: `shots/a%20b.png` names the file
  // `shots/a b.png`. Decode BEFORE resolving — see `decodeAssetTarget`.
  const decodedRel = classified.kind === "asset" ? decodeAssetTarget(classified.relPath) : rawSrc;
  // Resolved once per render into a plain STRING — the effect below keys on it
  // rather than on the context object, whose identity churns with the parent.
  const resolvedPath =
    classified.kind === "asset" && ctx !== null
      ? resolveDocPath(ctx.currentDocPath, decodedRel)
      : null;
  const fetchAsset = ctx?.fetchAsset ?? null;
  const cache = ctx?.cache ?? null;

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setBlobUrl(null);
    setFailed(false);
    if (resolvedPath === null || fetchAsset === null) return;
    let cancelled = false;
    // Issue #512: lease from the document's cache — synchronous when another
    // surface already holds this image, and the cache (not this component)
    // owns the URL's lifetime, so cleanup releases rather than revokes.
    if (cache !== null) {
      const lease = cache.acquire(resolvedPath);
      if (lease.url !== null) setBlobUrl(lease.url);
      else {
        void lease.ready.then((url) => {
          if (cancelled) return;
          if (url === null) setFailed(true);
          else setBlobUrl(url);
        });
      }
      return () => {
        cancelled = true;
        lease.release();
      };
    }
    // Minted inside the async body; the cleanup below revokes it if it has
    // already been created, and the async body revokes it itself when the
    // cleanup ran first. Exactly one of the two paths ever fires.
    let minted: string | null = null;
    void (async () => {
      let blob: Blob | null = null;
      try {
        blob = await fetchAsset(resolvedPath);
      } catch {
        blob = null;
      }
      if (cancelled) return;
      if (blob === null) {
        setFailed(true);
        return;
      }
      const url = URL.createObjectURL(blob);
      if (cancelled) {
        URL.revokeObjectURL(url);
        return;
      }
      minted = url;
      setBlobUrl(url);
    })();
    return () => {
      cancelled = true;
      if (minted !== null) URL.revokeObjectURL(minted);
    };
  }, [resolvedPath, fetchAsset, cache]);

  if (classified.kind === "passthrough") {
    // eslint-disable-next-line jsx-a11y/alt-text -- alt is passed explicitly.
    return <img src={rawSrc} alt={altText} {...rest} />;
  }
  if (blobUrl !== null) {
    return (
      // eslint-disable-next-line jsx-a11y/alt-text -- alt is passed explicitly.
      <img
        src={blobUrl}
        alt={altText}
        data-dm-asset-path={resolvedPath ?? ""}
        className="dm-asset-image"
        {...rest}
      />
    );
  }
  return (
    <AssetPlaceholder
      alt={altText}
      filename={assetFilename(resolvedPath ?? decodedRel)}
      state={ctx === null ? "unavailable" : failed ? "failed" : "loading"}
    />
  );
}

// ---------------------------------------------------------------------------
// rehypeSourcePos plugin
// ---------------------------------------------------------------------------

/**
 * Rehype plugin factory that copies each element's position (from the hast
 * tree) into a `data-sourcepos` attribute so rendered block/inline elements
 * carry their remark source positions. WEB-006 reads these to map text
 * selections to marker anchor offsets.
 *
 * Format: "startLine:startCol:startOffset-endLine:endCol:endOffset"
 * This is the hook WEB-003 writes and WEB-006 consumes.
 *
 * `mapper` turns a PARSED offset into a RAW-DOCUMENT offset. A plain number is
 * accepted as shorthand for "add this base", which is all either surface
 * needed before issue #208: the read surface renders the whole document
 * (base 0), and block-render.ts (the ProseMirror islands) renders a single
 * block's source in isolation (base = the block's own start offset).
 *
 * Since #208 both surfaces parse MARKER-STRIPPED text (see
 * {@link useStrippedSource}), so they pass a mapper that ALSO re-adds the bytes
 * the strip removed. Either way every `data-sourcepos` offset in the DOM is a
 * raw-document offset, which is the contract everything downstream reads.
 *
 * Start and end are mapped by different functions on purpose — see
 * `StrippedMarkerMap`. LINE/COLUMN are deliberately left describing the string
 * that was parsed: nothing reads them, and a position that exists only after a
 * removal has no meaningful line/column in the raw document. Only the OFFSETS
 * are load-bearing.
 */
export interface SourcePosMapper {
  start: (offset: number) => number;
  end: (offset: number) => number;
}

/** The identity mapper plus a constant base — the pre-#208 behaviour. */
export function baseSourcePos(base = 0): SourcePosMapper {
  return { start: (o) => o + base, end: (o) => o + base };
}

export const makeRehypeSourcePos =
  (mapper: number | SourcePosMapper = 0): Plugin<[], Root> =>
  () =>
  (tree: Root) => {
    const map = typeof mapper === "number" ? baseSourcePos(mapper) : mapper;
    visit(tree, "element", (node: Element) => {
      const pos = node.position;
      if (pos === undefined) return;
      const { start, end } = pos;
      node.properties = node.properties ?? {};
      node.properties["dataSourcepos"] =
        `${start.line}:${start.column}:${map.start(start.offset ?? 0)}-` +
        `${end.line}:${end.column}:${map.end(end.offset ?? 0)}`;
    });
  };

/**
 * Issue #208 part A — WHY THE RENDER SURFACES STRIP BEFORE THEY PARSE.
 *
 * `skipHtml` drops html mdast nodes, and CommonMark's HTML block kind 2 says a
 * `<!--` at the start of a line — or immediately after a list-item prefix —
 * opens a block that runs to the END of the line containing `-->`. So
 * `skipHtml` dropped the marker AND every word that shared its line:
 *
 *   "- **R3.** … are d\n<!-- @draftmesh… --> Pilot partners are listed in …"
 *
 * rendered with no "Pilot partners" sentence at all, and
 *
 *   "- <!-- @draftmesh… -->**R3.** Invitations"
 *
 * rendered as an EMPTY list item. The guest was shown less than the document
 * said, with nothing to indicate it. Removing the marker bytes before markdown
 * ever sees them is the only fix that keeps the prose; `skipHtml` stays on as
 * the defence-in-depth gate for every other html node (and for degraded
 * marker-shaped spans, which the parser leaves in prose and the strip
 * therefore keeps — see the residual note on #208).
 *
 * HOW REACHABLE IS THAT SHAPE? Not from this system's own writes: safeSpliceOffset
 * (packages/engine/src/docs/marker-ops.ts) runs `ownLineMarker` after
 * `markdownSafeOffset`, and `padMarkerForSplice` forces the trailing newline, so
 * a markdown marker the daemon writes is always alone on its line — a survey of
 * the live DraftMesh Docs workspace found 80 parsed markers and none with prose
 * after the close. It is a HAND EDIT or a FOREIGN TOOL that produces it, which
 * files-on-disk-is-truth positioning actively invites, and which the render path
 * therefore has to survive. That reachability is also why WHICH bytes get
 * removed is decided narrowly — see `ui/markdown-strip.ts`.
 *
 * The cost is that parsed offsets become STRIPPED-text offsets, so the surface
 * stamps `data-sourcepos` through this map. Everything downstream
 * (`workspaces/selection-anchor.ts`, `mobile/reader/marker-locate.ts`,
 * the island painters) keeps reading RAW offsets and never learns that
 * a strip happened.
 */
export function useStrippedSource(content: string): StrippedMarkerMap {
  return useMemo(() => stripMarkersForRender(content), [content]);
}

/** Non-hook form, for the static (widget) render path. */
export function strippedSourcePos(map: StrippedMarkerMap, base = 0): SourcePosMapper {
  return {
    start: (o) => base + map.toSourceStart(o),
    end: (o) => base + map.toSourceEnd(o),
  };
}

/**
 * Issue #883 (AC 14): the prose and fragment surfaces draw the TEXTLESS
 * glyph. Their DOM text is matched against document source — the mobile
 * reader's `marker-highlight.ts` walks every Text node, and `renderedForm`
 * of a link is its text alone — so a literal "↗" inside the anchor makes a
 * comment anchored across the link miss its exact match. The glyph was
 * `aria-hidden` in both forms, so the link's accessible name is unchanged.
 */
function ProseLink(props: Parameters<typeof DmLink>[0]): JSX.Element {
  return <DmLink {...props} externalGlyph="textless" />;
}

/** A table in its own box, so the wide canvas can line it up with the prose (styles.css, `.dm-table-wrap`). */
function ProseTable({ node: _node, ...rest }: JSX.IntrinsicElements["table"] & ExtraProps): JSX.Element {
  return (
    <div className="dm-table-wrap">
      <table {...rest} />
    </div>
  );
}

const PROSE_COMPONENTS: Components = { a: ProseLink, img: DmImage, span: DmSpan, table: ProseTable };

export function ProseMarkdown(props: { content: string }): JSX.Element {
  // Issue #208 part A: parse the MARKER-STRIPPED text, stamp raw offsets.
  const stripped = useStrippedSource(props.content);
  const rehypeSourcePos = useMemo(
    () => makeRehypeSourcePos(strippedSourcePos(stripped)),
    [stripped]
  );
  // Issue #883: autodetected references, after remark-gfm (spec Part A).
  const defaultRepo = useDefaultRepo(stripped.text);
  const remarkPlugins = useMemo<PluggableList>(
    () => [remarkGfm, remarkFrontmatter, [remarkDmReferences, { defaultRepo }]],
    [defaultRepo]
  );

  // Empty document: react-markdown renders nothing for an empty string; show an
  // accessible status note instead of a blank area. Keyed off the RAW content
  // so a document that is nothing but markers renders the same blank prose area
  // it always has, rather than newly claiming to be empty.
  if (props.content.trim() === "") {
    return (
      <div data-dm-render-root className="prose-dm">
        <p role="status" className="text-sm text-zinc-500 italic">
          This document is empty.
        </p>
      </div>
    );
  }

  return (
    // data-dm-render-root marks the prose container for WEB-006 DOM queries.
    <div data-dm-render-root className="prose-dm max-w-none">
      {/*
        remarkPlugins: remark-gfm adds GFM tables / strikethrough / task-lists /
        autolinks — real docs use GFM markdown.

        skipHtml: drops all html mdast nodes (degraded marker-shaped spans and
        any other HTML in the file). This is the single most important safety
        gate: it satisfies "never execute HTML". It says nothing about bytes
        markdown parsed as CODE — a `<!-- @draftmesh… -->` inside a fence is a
        code example and renders, here as on GitHub.

        rehypePlugins: rehypeSlug adds GitHub-compatible id attributes to
        heading elements (e.g. ## My Heading → <h2 id="my-heading">) so
        that LINK-NAV fragment scroll targets exist in the DOM.
        rehypeSourcePos writes data-sourcepos on every block/inline element.
        WEB-006 reads these to map selections to anchors.
        NO rehype-raw here — that would execute HTML, which is forbidden.
      */}
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={[rehypeSlug, rehypeSourcePos]}
        skipHtml
        urlTransform={dmUrlTransform}
        components={PROSE_COMPONENTS}
      >
        {stripped.text}
      </ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Issue #762: FragmentMarkdown — a suggestion payload rendered on a card.
//
// A sibling of ProseMarkdown, NOT a variant of it. A suggestion's anchor and
// replacement are markdown fragments shown inside a review card, and three
// things ProseMarkdown does would be wrong there:
//   - `data-dm-render-root` makes a selection count as PROSE for anchoring
//     (workspaces/selection-anchor.ts), so a reviewer could anchor a comment
//     to payload offsets. None here.
//   - `rehypeSlug` mints heading ids; a payload's `## 13.` would steal the
//     document's fragment scroll. None here, and no `data-sourcepos`.
//   - `DmImage` passes remote URLs through. Here every image is an inert
//     `[image: alt]` placeholder and nothing is fetched.
// Same safety gates otherwise: markers stripped before the parse, `skipHtml`,
// no rehype-raw, `dmUrlTransform` (a `javascript:` href is emptied), DmLink.
// No remark-frontmatter: a replacement that starts with `---` is content.
// ---------------------------------------------------------------------------

/**
 * An image that is never fetched: `[image: alt]` text in a span. Used by
 * FragmentMarkdown and by CommentMarkdown's opt-in `inertImages`. Only the alt
 * is read — no `src`, no handler, nothing else reaches the DOM.
 */
export function InertImage(
  props: ImgHTMLAttributes<HTMLImageElement> & { node?: unknown }
): JSX.Element {
  const alt = typeof props.alt === "string" && props.alt.trim() !== "" ? props.alt : "image";
  return (
    <span className="dm-sc-img" data-dm-inert-image="">
      [image: {alt}]
    </span>
  );
}

function fragmentHeading(level: 1 | 2 | 3 | 4 | 5 | 6) {
  return function FragmentHeading(props: { node?: unknown; children?: ReactNode }): JSX.Element {
    // Only children pass through — never an id or any other attribute.
    const Tag = `h${level}` as const;
    return <Tag className={`dm-sc-h dm-sc-h${level}`}>{props.children}</Tag>;
  };
}

const FRAGMENT_COMPONENTS: Components = {
  a: ProseLink,
  span: DmSpan,
  img: InertImage,
  h1: fragmentHeading(1),
  h2: fragmentHeading(2),
  h3: fragmentHeading(3),
  h4: fragmentHeading(4),
  h5: fragmentHeading(5),
  h6: fragmentHeading(6),
};

/**
 * A suggestion fragment rendered at card scale. See the block comment above.
 * `components` adds element renderers on top of the fragment's own (#1172
 * Unit 3: the table lane marks its − / + rows and changed cells); it never
 * replaces the link, image or heading rules. Pass a stable object.
 */
export function FragmentMarkdown(props: { content: string; components?: Components }): JSX.Element {
  const text = useMemo(() => stripMarkersForRender(props.content).text, [props.content]);
  const extra = props.components;
  const components = useMemo<Components>(
    () => (extra === undefined ? FRAGMENT_COMPONENTS : { ...extra, ...FRAGMENT_COMPONENTS }),
    [extra]
  );
  // Issue #883: a fragment sees only itself, so its default repo is its own.
  const defaultRepo = useDefaultRepo(text);
  const remarkPlugins = useMemo<PluggableList>(
    () => [remarkGfm, [remarkDmReferences, { defaultRepo }]],
    [defaultRepo]
  );
  return (
    <div className="dm-sc-md prose-comment">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        skipHtml
        urlTransform={dmUrlTransform}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
