import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import rehypeSlug from "rehype-slug";
import { createElement } from "react";
import type { AnchorHTMLAttributes, ImgHTMLAttributes, ReactElement } from "react";
import { DmLink, dmUrlTransform, makeRehypeSourcePos, strippedSourcePos } from "../ui/markdown-view";
import { stripMarkersForRender } from "../ui/markdown-strip";
import { classifyImageSrc } from "../ui/doc-links";
import remarkDmReferences from "../ui/remark-dm-references";

/** Issue #883: per-DOCUMENT render inputs a single block cannot see. */
export interface RenderBlockOptions {
  /** The default repository for bare `#123` (spec D4), computed ONCE per
   *  document by the caller (`defaultRepoForMarkdown` over the whole text):
   *  a block cannot see another block's frontmatter or links. */
  defaultRepo?: { owner: string; repo: string } | null;
}

/**
 * Attribute carrying a document-relative image target through the static
 * `renderToStaticMarkup` → `innerHTML` boundary. This surface is NOT a live
 * React tree — hooks never run, so `DmImage`'s fetch effect cannot — so the
 * `src` is deliberately withheld (a bare relative src would fire a bogus
 * same-origin request against the SPA route).
 *
 * #1460 U4: the ProseMirror island NodeView (pm-islands.ts) hydrates it,
 * leasing through the document's asset cache as pm-image.ts's NodeView does,
 * and upgrades the inert document references the same way.
 */
export const ASSET_SRC_ATTR = "data-dm-asset-src";

/**
 * `img` renderer for the static (island) surface. Passthrough srcs — absolute
 * URLs, raster `data:` URIs, protocol-relative, root-absolute `/help/…` —
 * keep a real `src`; a document-relative target becomes a srcless `<img>`
 * carrying `data-dm-asset-src` for the hydration pass.
 */
function StaticAssetImg(props: ImgHTMLAttributes<HTMLImageElement>): ReactElement {
  const { src, alt, ...rest } = props;
  const rawSrc = typeof src === "string" ? src : "";
  const altText = typeof alt === "string" ? alt : "";
  const classified = classifyImageSrc(rawSrc);
  if (classified.kind === "passthrough") {
    return createElement("img", { ...rest, src: rawSrc, alt: altText });
  }
  return createElement("img", { ...rest, [ASSET_SRC_ATTR]: rawSrc, alt: altText });
}

/**
 * Issue #883 (G1): `a` renderer for the static (island) surface — `DmLink`
 * itself, so classification and target/rel are the React surfaces' own, with
 * the TEXT-FREE ↗: this surface's text is matched against source by the
 * suggestion pass and selection anchoring (see `ExternalLinkGlyph`).
 */
function StaticLink(props: AnchorHTMLAttributes<HTMLAnchorElement>): ReactElement {
  return createElement(DmLink, { ...props, externalGlyph: "textless" });
}

/**
 * Render ONE markdown block to a static HTML string — the body of a
 * ProseMirror island (pm-islands.ts), a block the PM schema cannot hold
 * losslessly.
 *
 * Markers are removed BEFORE the parse (issue #208 — `useStrippedSource` in
 * markdown-view.tsx carries the CommonMark HTML-block reasoning; the short
 * version is that `skipHtml` alone swallows the prose sharing a line-start
 * marker's line, so `- <!-- @draftmesh… -->**R3.** Invitations` rendered as an
 * empty list item). Only the bytes markdown itself would have parsed as html
 * are removed — `ui/markdown-strip.ts` says why the wider parser-driven span
 * list deletes visible prose. `skipHtml` stays on for everything else. Chips
 * are drawn by the annotation layer, not inline here (Slice 1).
 *
 * Every element's data-sourcepos still carries ABSOLUTE RAW doc offsets — the
 * mapper re-adds the stripped bytes and then `blockStartOffset` — so
 * selection-anchor.ts and the island painters keep speaking raw-document
 * coordinates.
 */
export function renderBlockHtml(
  blockSource: string,
  blockStartOffset: number,
  options: RenderBlockOptions = {}
): string {
  const stripped = stripMarkersForRender(blockSource);
  return renderToStaticMarkup(
    createElement(
      "div",
      { "data-dm-render-root": "" },
      createElement(
        ReactMarkdown,
        {
          // Issue #883: autodetected references (spec Part A). A document
          // reference is emitted as an inert `span[data-dm-docref]`, which
          // the island NodeView upgrades once the resolver names it.
          remarkPlugins: [
            remarkGfm,
            remarkFrontmatter,
            [remarkDmReferences, { defaultRepo: options.defaultRepo ?? null }],
          ],
          rehypePlugins: [
            rehypeSlug,
            makeRehypeSourcePos(strippedSourcePos(stripped, blockStartOffset)),
          ],
          skipHtml: true,
          urlTransform: dmUrlTransform,
          // Issue #883 (G1): anchors go through DmLink — the same
          // classification and markup the React surfaces use, so an external
          // link carries target="_blank" rel="noopener noreferrer" and the ↗
          // glyph here too. With no DocLinkContext in this static render an
          // internal href stays a plain anchor.
          components: { img: StaticAssetImg, a: StaticLink },
        },
        stripped.text
      )
    )
  );
}
