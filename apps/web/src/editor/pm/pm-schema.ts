// Phase 2a projection schema — the ProseMirror shape that md-to-pm.ts parses
// into and a later serializer parses back out of. Two things live here:
//
// 1. OpaqueBlock: the escape hatch for any top-level block the parser can't
//    confidently round-trip (raw HTML, unusual code or table shapes, ...). It
//    carries the exact source slice as `rawText` so the serializer can emit
//    it verbatim without needing to understand it.
// 2. A set of "mdMarker"-style global attributes recording which literal
//    source syntax produced a mark/node (e.g. `**bold**` vs `__bold__`), so a
//    later byte-faithful serializer can reproduce the author's original
//    punctuation instead of always normalizing to one style.
//
// None of this is wired into pm-editor.tsx yet — buildPmSchema() is usable
// headless (no DOM) so md-to-pm.ts's parser can run in tests and in the
// editor alike.
import { Extension, getSchema, Mark, markInputRule, mergeAttributes, Node } from "@tiptap/core";
import type { AnyExtension } from "@tiptap/core";
import Code from "@tiptap/extension-code";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { findCommentRegions, findMarkerRegions } from "@draftmesh/contracts";

import { SourceFaithfulDomParser } from "./pm-dom-parser";
import { FrontmatterNode } from "./pm-frontmatter";
import { parseBlockMdast } from "./pm-mdast";
import { LiteralAutolinkEdge } from "./pm-literal-autolink-edge";
import { SoftWrapDisplay } from "./pm-soft-wrap-display";
import { SoftWrapJoinGuard } from "./pm-soft-wrap-join";
import { SuggestDel, SuggestIns } from "./pm-suggest-marks";
import { TrailingWhitespaceOwnership } from "./pm-trailing-whitespace";
import { ItemLooseRefresh } from "./pm-item-loose";

/** Matches md-to-pm.ts's own DRAFTMESH_TOKEN check (kept in sync manually — see stripMarkerCommentsForDisplay). */
const DRAFTMESH_DISPLAY_TOKEN = "@draftmesh{";

/**
 * Display-only stripping for opaque islands: when a block is demoted to an
 * OpaqueBlock because a `@draftmesh` marker comment is glued directly to
 * following prose (no blank line), md-to-pm.ts's inline `html` case can't
 * confidently re-attach the marker as a chip, and the whole block falls back
 * to its raw source slice. That raw slice legitimately needs to show verbatim
 * bytes for constructs like tables or fenced code — but a marker comment's
 * `@draftmesh{...}` envelope is never meant to be human-visible prose, so
 * leaking it as displayed text is wrong even though demotion itself is
 * correct.
 *
 * This reuses `findCommentRegions` (the same lexical HTML-comment scanner
 * md-to-pm.ts's `findMarkerChips` is built on) to find every `<!-- ... -->`
 * span in `rawText`, and removes exactly the spans whose inner content starts
 * with the canonical `@draftmesh{` envelope token — nothing else is trimmed
 * or collapsed. It does NOT validate the JSON payload the way `parseMarkers`
 * does, so it's a conservative, lexical-only pass: a false negative (an
 * unusual marker shape it doesn't recognize) only leaves ugly bytes visible;
 * a false positive (stripping something that merely looks like a marker
 * comment) only hides display text. Neither can corrupt data because the
 * node's `rawText` attribute — what pm-block-serialize.ts actually
 * serializes — is never touched by this function.
 */
export function stripMarkerCommentsForDisplay(rawText: string): string {
  const regions = findCommentRegions(rawText);
  if (regions.length === 0) return rawText;

  let out = "";
  let cursor = 0;
  for (const region of regions) {
    const inner = rawText.slice(region.start + 4, region.end - 3).trim();
    if (!inner.startsWith(DRAFTMESH_DISPLAY_TOKEN)) continue;
    out += rawText.slice(cursor, region.start);
    cursor = region.end;
  }
  out += rawText.slice(cursor);
  return out;
}

/**
 * StarterKit's bundled Code mark ships `excludes: "_"` (excludes ALL other
 * marks). ProseMirror's `Mark.addToSet` silently DROPS an added mark when an
 * existing mark in the set excludes it — so `suggestIns`/`suggestDel`
 * addMark calls on text inside a code span were silently no-ops, a byte leak
 * for the suggest-capture pipeline (stamped ins never lands, so
 * stripPendingSuggestions can't remove it; committed-text deletes over code
 * were silent no-ops). Re-declare Code's exclusivity against only the real
 * formatting marks in this schema (preserving code's exclusivity against
 * itself and other formatting), so the pending-suggestion marks can coexist
 * with `code`. If a new formatting mark is ever added to this schema it must
 * be appended here — the parity test in pm-suggest-marks.test.ts pins the
 * full mark set and this string so a future addition fails loudly instead of
 * silently becoming code-compatible.
 */
const SuggestCompatibleCode = Code.extend({
  excludes: "code bold italic link strike",
});

/** `~~text~~` typed at the end of a word run: Tiptap Strike's own input rule. */
const STRIKE_INPUT_RULE = /(?:^|\s)(~~(?!\s+~~)((?:[^~]+))~~(?!\s+~~))$/;

/**
 * #1456 (one-model editor U3.1, spec D3): GFM strikethrough, mdast `delete`.
 * `mdMarker` (MarkdownStyleAttributes below) remembers `~~` or `~`, so
 * pm-block-serialize.ts writes the source's own delimiter back. Rendered as
 * `<del>`, the element View's remark-gfm pipeline renders. Typed fresh, the
 * input rule turns `~~text~~` into the mark and Mod-Shift-S toggles it; both
 * write `~~`. Declared here rather than through StarterKit's Strike so the
 * DOM element and the commands are this projection's own (StarterKit's
 * `strike: false` stays).
 */
export const StrikeMark = Mark.create({
  name: "strike",

  parseHTML() {
    return [
      { tag: "del" },
      { tag: "s" },
      { tag: "strike" },
      {
        style: "text-decoration",
        consuming: false,
        getAttrs: (style) => (typeof style === "string" && style.includes("line-through") ? {} : false),
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ["del", mergeAttributes(HTMLAttributes), 0];
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Shift-s": () => this.editor.commands.toggleMark(this.name),
    };
  },

  addInputRules() {
    return [markInputRule({ find: STRIKE_INPUT_RULE, type: this.type })];
  },
});

/**
 * Linkify treats every domain-looking token as a URL, including ordinary
 * filenames such as `notes.md`. DraftMesh documents mention filenames far
 * more often than bare domains, so automatic links require an explicit URL
 * signal. Tiptap applies this predicate to both typed autolinking and
 * link-on-paste over a selection; parsed Markdown links and toolbar-created
 * links do not go through it.
 */
export function shouldAutoLinkExplicitUrl(url: string): boolean {
  return /^(?:https?:\/\/|www\.)/i.test(url);
}

/**
 * Non-editable island: holds a block's verbatim source text. Atomic (a single
 * unsplittable unit from ProseMirror's point of view) and isolating (nothing
 * inside it merges with neighboring content). `rawText` is rendered as plain
 * text, never innerHTML — it may contain untrusted markup lifted straight
 * from the source file. A later story adds a proper NodeView for editing
 * affordances; for now this is a read-only projection target.
 */
export const OpaqueBlock = Node.create({
  name: "opaqueBlock",
  group: "block",
  atom: true,
  isolating: true,
  selectable: true,
  defining: true,

  addAttributes() {
    return {
      rawText: { default: "" },
      kind: { default: "opaque" },
      sourceFrom: { default: 0 },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-opaque-block]" }];
  },

  renderHTML({ HTMLAttributes }) {
    const rawText = typeof HTMLAttributes.rawText === "string" ? HTMLAttributes.rawText : "";
    const kind = typeof HTMLAttributes.kind === "string" ? HTMLAttributes.kind : "opaque";
    // Display-only: strip any glued `@draftmesh` marker comment bytes out of
    // what's shown. `rawText` itself (the attr, and what
    // pm-block-serialize.ts serializes) is untouched — this only affects the
    // DOM text content, so round-tripping stays byte-exact. See
    // stripMarkerCommentsForDisplay's doc comment for why this is safe to do
    // conservatively.
    const displayText = stripMarkerCommentsForDisplay(rawText);
    return ["div", { "data-opaque-block": "", "data-kind": kind }, displayText];
  },
});

/**
 * #1451 U1b (spec D11): a top-level block a progressive parse has not
 * projected yet. It holds the block's verbatim slice exactly like an island
 * (and serializes as it), but it is not an island: no island chrome, no
 * "Edit in code view", and the editor replaces it with the full parse's node
 * in an idle slice (pm-hydrate.ts) — or synchronously, before any editing
 * input or any `parseMarkdownToPm` of the same source, or (#1460 U4) on its
 * own when a read-only view needs it (a press on it, a copy over it, an
 * anchor, reveal, cue or suggestion in it). Native browser find over one
 * matches its raw text until then. Not selectable, so a
 * click never node-selects one. The raw text is rendered as plain text
 * (never innerHTML) with marker comments hidden, and `content-visibility`
 * keeps an off-screen one out of layout.
 */
export const PendingBlock = Node.create({
  name: "pendingBlock",
  group: "block",
  atom: true,
  isolating: true,
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      rawText: { default: "" },
      kind: { default: "pending" },
      sourceFrom: { default: 0 },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-pending-block]" }];
  },

  renderHTML({ HTMLAttributes }) {
    const rawText = typeof HTMLAttributes.rawText === "string" ? HTMLAttributes.rawText : "";
    return [
      "div",
      {
        "data-pending-block": "",
        class: "dm-pending-block",
        style: "white-space: pre-wrap; content-visibility: auto; contain-intrinsic-size: auto 3em;",
      },
      stripMarkerCommentsForDisplay(rawText),
    ];
  },

  // Plain text of a not-yet-projected block (a backstop: the input guard
  // hydrates before a copy) is what is on screen, never the hidden marker
  // envelopes, which pasted elsewhere would duplicate a marker id.
  renderText({ node }) {
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" ? stripMarkerCommentsForDisplay(rawText) : "";
  },
});

/** Capitalize a marker type for the chip's fallback aria-label ("comment" -> "Comment"). */
function capitalize(word: string): string {
  return word.length > 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

/**
 * The in-document chip glyph for a marker type. ONE rule, two surfaces:
 * this schema's headless `renderHTML` and the live NodeView in
 * pm-marker-chips.ts (which imports this). (#1460 U4 deleted the CM6 widget
 * copy along with the rendered CodeMirror surface.)
 *
 *  - a suggestion must not read as a comment (live feedback 2026-07-07:
 *    "the suggestion … becomes a comment instead") — same pencil the
 *    ReadSelectionMenu's Suggest action uses;
 *  - a question must not read as a comment either (question-markers D5) —
 *    `❓`, so an unanswered ask is spottable while reading;
 *  - everything else keeps the speech bubble.
 */
export function markerChipGlyph(markerType: string): string {
  if (markerType === "suggestion") return "✏️";
  if (markerType === "question") return "❓";
  return "💬";
}

/**
 * An inline `@draftmesh` marker comment (e.g. `<!-- @draftmesh{...} -->`),
 * projected as an atomic inline chip instead of degrading its whole block to
 * an OpaqueBlock. `rawText` carries the verbatim marker bytes so
 * pm-block-serialize.ts can emit them back unchanged; the rest of the
 * attributes are display-only bookkeeping lifted from the parsed
 * `Annotation` at parse time (see md-to-pm.ts). Same text-not-innerHTML
 * discipline as OpaqueBlock: `rawText` is never rendered into the DOM, it's
 * only carried for round-tripping.
 */
export const MarkerChip = Node.create({
  name: "markerChip",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      rawText: { default: "" },
      markerId: { default: "" },
      markerType: { default: "comment" },
      author: { default: null },
      principalKind: { default: null },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-marker-chip]" }];
  },

  renderHTML({ HTMLAttributes }) {
    const markerId = typeof HTMLAttributes.markerId === "string" ? HTMLAttributes.markerId : "";
    const markerType = typeof HTMLAttributes.markerType === "string" ? HTMLAttributes.markerType : "comment";
    const author = typeof HTMLAttributes.author === "string" ? HTMLAttributes.author : null;
    const label = author !== null ? `${capitalize(markerType)} by ${author}` : capitalize(markerType);
    return [
      "span",
      {
        "data-marker-chip": "",
        "data-marker-id": markerId,
        "data-marker-type": markerType,
        class: "dm-marker-chip",
        "aria-label": label,
      },
      markerChipGlyph(markerType),
    ];
  },
});

/**
 * #1456: whether `raw` is one inline HTML token this projection would have
 * made an `HtmlInline` from: exactly one inline `html` node when it sits
 * between two letters, on one line, holding no DraftMesh marker envelope
 * (canonical, malformed or legacy; `findMarkerRegions`). A pasted
 * `span[data-dm-html-inline]` is trusted only when it passes, so a clipboard
 * can never forge a marker envelope into the file.
 */
export function isInlineHtmlToken(raw: string): boolean {
  if (raw === "" || /[\r\n]/.test(raw) || findMarkerRegions(raw).length > 0 || raw.includes("@draftmesh")) return false;
  const root = parseBlockMdast("a" + raw + "a");
  const paragraph = root.children.length === 1 ? root.children[0] : undefined;
  if (paragraph?.type !== "paragraph" || paragraph.children.length !== 3) return false;
  const html = paragraph.children[1]!;
  return html.type === "html" && html.value === raw;
}

/**
 * #1456 (one-model editor U3.1, spec D3): one inline HTML token that is not a
 * DraftMesh marker (`<kbd>`, `</kbd>`, `<br>`, a human `<!-- note -->`),
 * projected as an atom holding its verbatim bytes, so the paragraph around it
 * stays editable. mdast gives one inline `html` node per tag, so a
 * `<kbd>Ctrl</kbd>` is two atoms with ordinary editable text between them.
 *
 * `rawText` carries the bytes, written back verbatim (pm-block-serialize.ts
 * `leafToPhrasing`), exactly like `MarkerChip.rawText` and
 * `ImageNode.rawText`. It is RENDERED AS TEXT, never as markup: a muted
 * monospace chip showing the tag itself (styles.css `.dm-html-inline`). View
 * drops inline HTML (markdown-view.tsx `skipHtml`), so nothing in the editor
 * may run it. It is not a marker: deleting one is an ordinary deletion
 * (pm-serialize.ts's deleted-chip byte preservation is markerChip-only), and
 * a malformed `@draftmesh{…}` comment never becomes one (md-to-pm.ts keeps its
 * block an island). Nothing in the editor creates one from typing: a typed
 * `<kbd>` is text, written escaped.
 */
export const HtmlInline = Node.create({
  name: "htmlInline",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      rawText: { default: "" },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-dm-html-inline]",
        getAttrs: (element) => {
          const raw = (element as HTMLElement).getAttribute("data-dm-html-raw") ?? "";
          return isInlineHtmlToken(raw) ? { rawText: raw } : false;
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    const rawText = typeof HTMLAttributes.rawText === "string" ? HTMLAttributes.rawText : "";
    return [
      "span",
      { "data-dm-html-inline": "", "data-dm-html-raw": rawText, class: "dm-html-inline", spellcheck: "false" },
      rawText,
    ];
  },

  // A plain-text copy carries the tag as written, which a markdown paste
  // reads back as the same token.
  renderText({ node }) {
    const rawText = node.attrs["rawText"];
    return typeof rawText === "string" ? rawText : "";
  },
});

/**
 * #1456: an `htmlInline` atom whose bytes hold a `|` or a `\` has no way to
 * be written in a GFM table cell (a `|` ends the cell, and the cell writer's
 * `\|` escaping would rewrite the token's own bytes), so it cannot enter one.
 * A transaction that would put one in a cell (a drag, a paste, a cut and
 * paste) is refused, beside the island guard (pm-islands.ts), rather than
 * leaving a document that cannot be saved. Counted per step over the
 * changed ranges, so a table that already held one (never parsed editable)
 * never freezes later edits.
 */
function unwritableCellAtoms(doc: PMNode, from: number, to: number): number {
  let count = 0;
  doc.nodesBetween(from, to, (node, _pos, parent) => {
    if (node.type.name !== "htmlInline" || parent === null) return true;
    const role = parent.type.spec["tableRole"];
    const raw = node.attrs["rawText"];
    if ((role === "cell" || role === "header_cell") && typeof raw === "string" && /[|\\]/.test(raw)) count++;
    return false;
  });
  return count;
}

/** True when `tr` puts an `htmlInline` atom holding `|` or `\` into a table cell. */
export function insertsUnwritableCellHtml(tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  for (let i = 0; i < tr.steps.length; i++) {
    const before = tr.docs[i]!;
    const after = i + 1 < tr.docs.length ? tr.docs[i + 1]! : tr.doc;
    let grows = false;
    tr.steps[i]!.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (!grows && unwritableCellAtoms(after, newStart, newEnd) > unwritableCellAtoms(before, oldStart, oldEnd)) grows = true;
    });
    if (grows) return true;
  }
  return false;
}

export const HtmlInlineCellGuard = Extension.create({
  name: "htmlInlineCellGuard",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("dmHtmlInlineCellGuard"),
        filterTransaction: (tr) => !insertsUnwritableCellHtml(tr),
      }),
    ];
  },
});

/**
 * An inline markdown image (`![alt](src "title")`), projected as an atomic
 * inline node instead of degrading its whole paragraph to an OpaqueBlock
 * (issue #170).
 *
 * `rawText` is the load-bearing attribute and carries the VERBATIM source
 * span, exactly like `MarkerChip.rawText`. Three separate invariants rest on
 * it, which is why src/alt/title are display-only derivatives that are never
 * written back:
 *
 *  1. **Byte-exact serialization.** pm-block-serialize.ts emits `rawText` as
 *     an mdast `html` node, so every inline image form — `![](x.png)`,
 *     `![a](x.png "t")`, angle-bracket destinations, percent-escapes — round
 *     trips byte-for-byte without this projection having to re-derive markdown
 *     punctuation. md-to-pm.ts's round-trip probe is still the enforcement: a
 *     form that somehow fails to reproduce degrades to an island rather than
 *     corrupting bytes.
 *  2. **Anchor offsets.** pm-suggest-payload.ts's `searchableText`/
 *     `coarseWidth` walk counts this node's real SOURCE width. Returning 0
 *     (or the alt text) there would undercount every position after an image,
 *     and that estimate feeds the `spliceByteOffset` WRITTEN INTO A MARKER —
 *     a stored anchor on the wrong bytes, not a display glitch.
 *  3. **Read-only content.** The node is an atom with no editable inner text,
 *     so nothing in the editor can make src/alt/title disagree with `rawText`
 *     (no drag-resize, no upload, no alt editing — out of scope for #170).
 *
 * Reference-style images (`![alt][ref]`) are NOT projected: mdast gives them
 * an `imageReference` node whose definition lives in another block, which this
 * per-block projection cannot see, so they keep degrading to an opaque island.
 *
 * `renderHTML` deliberately does NOT emit an `<img src>`: this schema is
 * headless, and a document-relative src as a bare `<img src>` fires a
 * same-origin request against the SPA route (see `DmImage`'s doc comment). The
 * live editor swaps in pm-image.ts's NodeView, which resolves the src through
 * the same AssetFetcher every other surface uses. What renders here is the alt
 * text — which is also what the anchoring walk in pm-suggestion-decor.ts
 * contributes for this node, so it lines up with `stripInlineMarkdown`'s
 * `![alt](url)` → `alt` rule for every label that rule can parse (see that
 * walk's own comment for the narrow labels it cannot).
 */
export const ImageNode = Node.create({
  name: "image",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      /** Verbatim source span (`![alt](src "title")`) — see the doc comment. */
      rawText: { default: "" },
      src: { default: "" },
      alt: { default: "" },
      title: { default: null },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-dm-image]",
        getAttrs: (element) => {
          const el = element as HTMLElement;
          return {
            rawText: el.getAttribute("data-dm-image-raw") ?? "",
            src: el.getAttribute("data-dm-image-src") ?? "",
            alt: el.getAttribute("data-dm-image-alt") ?? "",
            title: el.getAttribute("data-dm-image-title"),
          };
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    const readString = (key: string): string =>
      typeof HTMLAttributes[key] === "string" ? (HTMLAttributes[key] as string) : "";
    const alt = readString("alt");
    const attrs: Record<string, string> = {
      "data-dm-image": "",
      "data-dm-image-raw": readString("rawText"),
      "data-dm-image-src": readString("src"),
      "data-dm-image-alt": alt,
    };
    const title = readString("title");
    if (title !== "") attrs["data-dm-image-title"] = title;
    return ["span", attrs, alt];
  },
});

/**
 * A top-level thematic break (`---`, `* * *`, ` ***`, …), projected as an
 * editable atom instead of a source-only island (issue #760, D1).
 *
 * `rawText` is the block's VERBATIM source line — the same contract as
 * `ImageNode.rawText` and `MarkerChip.rawText`: pm-block-serialize.ts returns
 * it as-is for a top-level rule, so every rule variant (spaced forms, 1–3
 * leading spaces, trailing spaces/tabs, a CRLF `\r`) is byte-identical by
 * construction. It has no `sourceFrom`, so a re-projection compares equal.
 *
 * `isolating` is load-bearing: without it, Delete at the end of a blockquote
 * just before a rule runs `joinForward` → `deleteBarrier`, which moves the
 * rule INTO the quote. Backspace from the start of the next paragraph still
 * deletes the rule through `joinBackward`'s atom branch.
 *
 * Nothing inserts one: StarterKit's `horizontalRule` stays off (no input rule,
 * command or toolbar/slash item). A pasted markdown or HTML rule arrives
 * through the paste parser (`parseHTML` keeps an in-editor copy's bytes; an
 * external `<hr>` becomes `---`). No NodeView — `renderHTML` is the DOM, and
 * styles.css's `.prose-dm hr` draws it as Read's hairline.
 */
export const ThematicBreakNode = Node.create({
  name: "thematicBreak",
  group: "block",
  atom: true,
  selectable: true,
  isolating: true,
  draggable: false,

  addAttributes() {
    return {
      rawText: { default: "---" },
    };
  },

  parseHTML() {
    return [
      {
        tag: "hr",
        getAttrs: (element) => {
          const raw = (element as HTMLElement).getAttribute("data-md-raw");
          return { rawText: raw !== null && raw !== "" ? raw : "---" };
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    const rawText = typeof HTMLAttributes.rawText === "string" && HTMLAttributes.rawText !== "" ? HTMLAttributes.rawText : "---";
    return ["hr", { "data-md-raw": rawText }];
  },
});

// -- Code blocks (#1458, one-model editor U3.3, spec D3) ------------------------

/** A fence a pasted `data-md-fence` may carry. */
const CODE_FENCE_RE = /^(?:`{3,}|~{3,})$/;
/** An info string a pasted `data-md-info` may carry: one line, and no backtick (a backtick fence cannot hold one). */
const CODE_INFO_RE = /^[^\r\n`]*$/;

/**
 * A top-level fenced or indented code block as an editable plain textblock:
 * monospace, whitespace kept, no formatting marks (only the suggest-capture
 * marks, so Suggest mode can track typing in it). Its text is the code as
 * mdast reads it; every other byte of the block rides on the `md*`
 * attributes (pm-code-block.ts `CodeBlockAttrs`), so an unchanged block
 * writes its slice and an edited one rewrites only its content. None of them
 * renders, except `data-md-fence`/`data-md-info`, which let an in-editor copy
 * keep its fence; a pasted value is trusted only in that shape. The defaults
 * write a canonical backtick fence.
 *
 * Enter and Shift-Enter insert a newline in the block. Tab is left alone (it
 * moves focus, as everywhere else in the editor; no keyboard trap). In Edit,
 * the fenced-code input rule, the slash menu and the toolbar make one from a
 * top-level paragraph (#1485, pm-code-block-create.ts); a markdown or HTML
 * paste can too. Syntax highlighting is not drawn: the island this
 * replaces rendered plain `<pre><code>` too.
 */
export const CodeBlockNode = Node.create({
  name: "codeBlock",
  group: "block",
  content: "text*",
  marks: "suggestIns suggestDel",
  code: true,
  defining: true,
  whitespace: "pre",

  addAttributes() {
    return {
      mdFence: {
        default: "```",
        parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-fence", CODE_FENCE_RE, "```"),
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs["mdFence"] === "" ? {} : { "data-md-fence": attrs["mdFence"] },
      },
      mdInfo: {
        default: "",
        parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-info", CODE_INFO_RE, ""),
        renderHTML: (attrs: Record<string, unknown>) =>
          typeof attrs["mdInfo"] === "string" && attrs["mdInfo"] !== "" ? { "data-md-info": attrs["mdInfo"] } : {},
      },
      // A pasted block takes a canonical closing fence (pm-code-block.ts
      // writes one of the opening fence's length when this one is shorter).
      mdClose: { default: "```", parseHTML: () => "```", rendered: false },
      mdTail: { default: "", parseHTML: () => "", rendered: false },
      mdIndent: { default: "    ", parseHTML: () => "    ", rendered: false },
      mdBlank: { default: "", parseHTML: () => "", rendered: false },
      mdEmptyLine: { default: false, parseHTML: () => false, rendered: false },
      mdLineEnding: { default: "\n", parseHTML: () => "\n", rendered: false },
    };
  },

  parseHTML() {
    return [{ tag: "pre", preserveWhitespace: "full" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["pre", { ...HTMLAttributes, class: "dm-code-block" }, ["code", 0]];
  },

  addKeyboardShortcuts() {
    const newline = (): boolean =>
      this.editor.state.selection.$from.parent.type.name === this.name && this.editor.commands.newlineInCode();
    return { Enter: newline, "Shift-Enter": newline };
  },

});

/**
 * #1457 (one-model editor U3.2): a fenced or indented code block inside a
 * list item, as a READ-ONLY atom. `rawText` is the block's lines with the
 * item's content column taken off each one (md-to-pm.ts convertNestedCode);
 * pm-block-serialize.ts writes it verbatim as flow HTML that the listItem
 * handler re-indents, so it is byte-identical by construction and no edit
 * can reach its bytes. Rendered as `<pre><code>` text (never innerHTML),
 * contenteditable false. In group `block` only because StarterKit's listItem
 * content is `paragraph block*`; one that lands at the top level (a lift, a
 * paste) serializes to its `rawText`, which md-to-pm.ts accepts only as a
 * closed fence or indented code, so it never swallows what follows.
 * `parseHTML` matches only its own `pre[data-list-code]` (an in-editor copy),
 * never a bare `<pre>`. #1458's editable `codeBlock` replaces it later
 * without changing bytes.
 */
export const ListCodeBlockNode = Node.create({
  name: "listCodeBlock",
  group: "block",
  atom: true,
  selectable: true,
  isolating: true,
  draggable: false,

  addAttributes() {
    return {
      rawText: { default: "", rendered: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: "pre[data-list-code]",
        getAttrs: (element) => ({ rawText: (element as HTMLElement).getAttribute("data-md-raw") ?? "" }),
      },
    ];
  },

  renderHTML({ node }) {
    const rawText = typeof node.attrs["rawText"] === "string" ? (node.attrs["rawText"] as string) : "";
    // #1460 U4: drawn as the code it holds (its fences or indent off), as
    // every rendered surface draws a code block; `data-md-raw` keeps the bytes.
    return [
      "pre",
      { "data-list-code": "", "data-md-raw": rawText, contenteditable: "false" },
      ["code", listCodeDisplayText(rawText)],
    ];
  },
});

/**
 * #1460 U4: the code a `listCodeBlock`'s `rawText` holds, as a markdown
 * renderer shows it: a fenced block without its opening and closing fence
 * lines, each line losing up to the opening fence's indent; an indented
 * block with up to four leading spaces off each line. Display only — the
 * bytes stay on `rawText`. Anything else (a pasted value of another shape)
 * is shown as it is.
 */
export function listCodeDisplayText(rawText: string): string {
  const lines = rawText.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const open = /^( {0,3})(`{3,}|~{3,})/.exec(lines[0] ?? "");
  if (open !== null) {
    const indent = open[1]!.length;
    const fence = open[2]!;
    const body = lines.slice(1);
    const last = body.at(-1);
    const close = last === undefined ? null : /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(last);
    if (close !== null && close[1]![0] === fence[0] && close[1]!.length >= fence.length) body.pop();
    return body.map((line) => line.replace(new RegExp(`^ {0,${indent}}`), "")).join("\n");
  }
  if (/^ {4}/.test(lines[0] ?? "")) {
    return lines.map((line) => line.replace(/^ {0,4}/, "")).join("\n");
  }
  return rawText;
}

// -- GFM tables (#1172 Unit 4, spec table-editing-and-row-anchors D7/D8) -----
//
// A table is `table` → `tableRow` → `tableHeaderCell` | `tableCell`, with the
// prosemirror-tables roles (`TableRoles` below) so `goToNextCell`,
// `CellSelection` and `tableEditing()` work with no new dependency. A cell
// holds one GFM line of inline content: text with the formatting marks, an
// image or a marker chip, never a hard break.
//
// Every byte the inline serializer does not produce rides as an attribute and
// is written back verbatim (pm-block-serialize.ts `serializeTableNode`): the
// delimiter row, each row's leading text (indent and optional pipe) and
// trailing text (optional pipe, spaces, a CRLF `\r`), and each cell's
// padding. So a cell edit rewrites that cell's content only, and every other
// byte of the table stays put. None of these attributes renders, except
// `align`, as an inline `text-align` style. They are also written to the DOM
// as `data-md-*` so an in-editor copy of a table keeps its bytes; md-to-pm.ts
// is the only thing that sets them from a file. `colspan`/`rowspan`/
// `colwidth` exist because prosemirror-tables' `TableMap` reads them: without
// them every cell maps to nothing and `fixTables` "repairs" every table on the
// first transaction. They are never anything but their defaults.

/** A GFM delimiter row, or a row's or cell's verbatim edge text: what a parsed `data-md-*` value must look like before it is trusted. */
const DELIMITER_ROW_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*\r?$/;
const ROW_LEAD_RE = /^[ \t]*\|?$/;
const ROW_TRAIL_RE = /^\|?[ \t]*\r?$/;
const CELL_PAD_RE = /^[ \t]*$/;

/** #1460 U4: a boolean list attribute drawn as a bare data attribute when true, never read back from HTML. */
function spreadFlag(attribute: string, name: string) {
  return {
    parseHTML: () => null,
    renderHTML: (attrs: Record<string, unknown>) => (attrs[name] === true ? { [attribute]: "" } : {}),
  };
}

/** A `data-md-*` value from pasted HTML, kept only when it has the shape md-to-pm.ts would have given it. */
function trustedAttr(element: HTMLElement, name: string, shape: RegExp, fallback: string | null): string | null {
  const value = element.getAttribute(name);
  return value !== null && shape.test(value) ? value : fallback;
}

function cellAlign(value: unknown): "left" | "right" | "center" | null {
  return value === "left" || value === "right" || value === "center" ? value : null;
}

/** The attributes both cell types share. */
function tableCellAttributes() {
  return {
    align: {
      default: null,
      parseHTML: (element: HTMLElement) => cellAlign(element.style.textAlign),
      renderHTML: (attrs: Record<string, unknown>) => {
        const align = cellAlign(attrs["align"]);
        return align === null ? {} : { style: `text-align: ${align}` };
      },
    },
    mdPadBefore: {
      default: " ",
      parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-pad-before", CELL_PAD_RE, " "),
      renderHTML: (attrs: Record<string, unknown>) => ({ "data-md-pad-before": attrs["mdPadBefore"] }),
    },
    mdPadAfter: {
      default: " ",
      parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-pad-after", CELL_PAD_RE, " "),
      renderHTML: (attrs: Record<string, unknown>) => ({ "data-md-pad-after": attrs["mdPadAfter"] }),
    },
    colspan: { default: 1, rendered: false },
    rowspan: { default: 1, rendered: false },
    colwidth: { default: null, rendered: false },
  };
}

/** One GFM line of inline content: no `hardBreak`. #1456: inline HTML tokens too. */
const TABLE_CELL_CONTENT = "(text | image | markerChip | htmlInline)*";

export const TableNode = Node.create({
  name: "table",
  group: "block",
  content: "tableRow+",
  isolating: true,
  // Deleting a whole table happens in code view only (D11), so Backspace
  // after one never node-selects it for a second Backspace to remove.
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      // Verbatim, its `\r` included. Null only for a table made in the
      // editor, which the serializer gives a plain `| --- |` row.
      mdDelimiterRow: {
        default: null,
        parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-delimiter", DELIMITER_ROW_RE, null),
        renderHTML: (attrs: Record<string, unknown>) =>
          typeof attrs["mdDelimiterRow"] === "string" ? { "data-md-delimiter": attrs["mdDelimiterRow"] } : {},
      },
    };
  },

  parseHTML() {
    // Only a table this editor rendered: an outside HTML table keeps
    // ProseMirror's default (its text, as paragraphs).
    return [{ tag: "table[data-dm-table]" }];
  },

  renderHTML({ HTMLAttributes }) {
    // The wrapper is ours, so it can scroll a wide table sideways (D13).
    return ["div", { class: "pm-table-wrap" }, ["table", { ...HTMLAttributes, "data-dm-table": "" }, ["tbody", 0]]];
  },
});

export const TableRowNode = Node.create({
  name: "tableRow",
  content: "(tableHeaderCell | tableCell)+",

  addAttributes() {
    return {
      mdLead: {
        default: "|",
        parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-lead", ROW_LEAD_RE, "|"),
        renderHTML: (attrs: Record<string, unknown>) => ({ "data-md-lead": attrs["mdLead"] }),
      },
      mdTrail: {
        default: "|",
        parseHTML: (element: HTMLElement) => trustedAttr(element, "data-md-trail", ROW_TRAIL_RE, "|"),
        renderHTML: (attrs: Record<string, unknown>) => ({ "data-md-trail": attrs["mdTrail"] }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "tr[data-dm-row]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["tr", { ...HTMLAttributes, "data-dm-row": "" }, 0];
  },
});

export const TableHeaderCellNode = Node.create({
  name: "tableHeaderCell",
  content: TABLE_CELL_CONTENT,
  isolating: true,

  addAttributes() {
    return tableCellAttributes();
  },

  parseHTML() {
    return [{ tag: "th[data-dm-cell]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["th", { ...HTMLAttributes, scope: "col", "data-dm-cell": "" }, 0];
  },
});

export const TableCellNode = Node.create({
  name: "tableCell",
  content: TABLE_CELL_CONTENT,
  isolating: true,

  addAttributes() {
    return tableCellAttributes();
  },

  parseHTML() {
    return [{ tag: "td[data-dm-cell]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["td", { ...HTMLAttributes, "data-dm-cell": "" }, 0];
  },
});

/** prosemirror-tables finds the table node types by `spec.tableRole`. */
const TABLE_ROLES: Readonly<Record<string, string>> = {
  table: "table",
  tableRow: "row",
  tableHeaderCell: "header_cell",
  tableCell: "cell",
};

const TableRoles = Extension.create({
  name: "tableRoles",
  extendNodeSchema(extension) {
    const role = TABLE_ROLES[extension.name];
    return role === undefined ? {} : { tableRole: role };
  },
});

/** The table node extensions (#1172 Unit 4), by name. */
export const TABLE_EXTENSION_NAMES: ReadonlySet<string> = new Set([
  TableNode.name,
  TableRowNode.name,
  TableHeaderCellNode.name,
  TableCellNode.name,
  TableRoles.name,
]);

/**
 * mdMarker/mdStyle/... global attributes: bookkeeping only, no rendering
 * behavior. They record which literal markdown syntax produced a mark/node so
 * a later serializer can reproduce it instead of normalizing to one style.
 * `rendered: false` keeps them out of the DOM output.
 */
const MarkdownStyleAttributes = Extension.create({
  name: "markdownStyleAttributes",

  addGlobalAttributes() {
    return [
      {
        types: ["bold"],
        attributes: {
          mdMarker: { default: "**", rendered: false },
        },
      },
      {
        types: ["italic"],
        attributes: {
          mdMarker: { default: "*", rendered: false },
        },
      },
      {
        // #1456: how a code span was written, when not as the library writes
        // it: `mdTicks` backticks around it, padded by one space each side when
        // `mdPad` (`` `` a`b `` ``, `` ` x ` ``). Both null (a span the library
        // writes that way, or one made in the editor) leaves the form to the
        // library. pm-block-serialize.ts keeps them only while they still
        // read back as the same code (`codeSpanFits`), else writes the
        // library's form. How it is written, never what it means, so the
        // re-projection probe ignores them (pm-probe.ts).
        types: ["code"],
        attributes: {
          mdTicks: { default: null, rendered: false },
          mdPad: { default: null, rendered: false },
        },
      },
      {
        // #1456: `~~` or `~`, the source's strikethrough delimiter.
        types: ["strike"],
        attributes: {
          mdMarker: { default: "~~", rendered: false },
        },
      },
      {
        // #1456: how a link was written. `"literal"` is a GFM autolink
        // literal (`https://x.test`, `www.x.test`, `a@b.test`), written back
        // bare while its text still implies its URL and the bare bytes read
        // back as the same link (pm-block-serialize.ts's reparse guard), else
        // as the library writes a link. `"angle"` is `<https://x.test>`. null
        // (an inline `[text](href)`, or a link made in the editor) leaves the
        // form to the library: `<url>` when the text implies the URL, else
        // `[text](href)`. It says how a link is written, never what it means,
        // so the re-projection probe ignores it (pm-probe.ts).
        types: ["link"],
        attributes: {
          mdAutolink: { default: null, rendered: false },
        },
      },
      {
        types: ["heading"],
        attributes: {
          mdStyle: { default: "atx", rendered: false },
          mdSetextUnderline: { default: null, rendered: false },
        },
      },
      {
        types: ["paragraph"],
        attributes: {
          // A top-level paragraph's source may end in horizontal whitespace
          // that mdast deliberately omits. Keep those invisible bytes on the
          // node so the block remains editable and dirty serialization can
          // reproduce them. Internal two-space hard breaks remain hardBreak
          // nodes with their own mdRaw attribute.
          mdTrailingWhitespace: { default: "", rendered: false },
          // Issue #1180: the source soft wrap ("\n" or "\r\n") an Enter split
          // consumed at this paragraph's start, kept so Backspace/Delete can
          // put it back on a rejoin. Session-only bookkeeping (md-to-pm never
          // sets it, the serializer never reads it); see pm-soft-wrap-join.ts.
          mdSoftWrapBefore: { default: "", rendered: false, keepOnSplit: false },
        },
      },
      {
        types: ["bulletList"],
        attributes: {
          mdBullet: { default: "-", rendered: false },
        },
      },
      {
        types: ["orderedList"],
        attributes: {
          // StarterKit's orderedList already carries `start` — this only adds
          // the delimiter bookkeeping alongside it.
          mdDelimiter: { default: ".", rendered: false },
        },
      },
      {
        // #1457: the content column (lead + marker + gap, relative to the
        // list's container) of the list's LAST item as read from the source.
        // A block after the list indented less than it was not the item's
        // own, so pm-block-serialize.ts never writes the last item's column
        // below it: an appended default item or a deleted wide one cannot
        // make the list absorb that block on reload. Bookkeeping (pm-probe.ts
        // ignores it); null for a list made in the editor.
        types: ["bulletList", "orderedList"],
        attributes: {
          mdTailColumn: { default: null, rendered: false, keepOnSplit: false },
        },
      },
      {
        types: ["hardBreak"],
        attributes: {
          mdRaw: { default: "\\\n", rendered: false },
        },
      },
      {
        types: ["listItem"],
        attributes: {
          // #1460 U4: both spreads are drawn as a bare `data-md-spread` /
          // `data-md-item-spread` when true, so Read can set a tight list
          // without paragraph gaps, as the rendered surface did (styles.css).
          // Display only: a paste never reads them back (`parseHTML` null
          // keeps the default, exactly as before they were drawn).
          mdSpread: { default: false, keepOnSplit: true, ...spreadFlag("data-md-spread", "mdSpread") },
          // #1457: a blank line between EVERY two of the item's children
          // (md-to-pm.ts everyGapBlank), apart from the list's spread
          // (`mdSpread`, a blank line between items). The item's children
          // join on either.
          // Kept on a split: the new item takes the children after the caret.
          mdItemSpread: { default: false, keepOnSplit: true, ...spreadFlag("data-md-item-spread", "mdItemSpread") },
          // #1476: a blank line between ANY two of the item's children
          // (mdast's own `listItem.spread`), which is what makes a markdown
          // renderer draw the whole list loose. Display only, for Read's
          // tight-list rule (styles.css): `mdItemSpread` is the narrower
          // every-gap fact the serializer needs, so a mixed item
          // (`- a\n\n  b\n  - c`) carries this and not that. Nothing writes
          // it back, and pm-probe.ts ignores it; pm-item-loose.ts re-derives
          // it from an edited item's bytes on entering Read.
          mdItemLoose: { default: false, keepOnSplit: true, ...spreadFlag("data-md-item-loose", "mdItemLoose") },
          // #1457 (one-model editor U3.2): one item's own geometry and task
          // state, read from its source by md-to-pm.ts and written back by
          // pm-block-serialize.ts's listItem handler. Every default is what
          // the converter reads from canonical bytes (`- a`, `1. a`), so a
          // freshly created item re-projects equal to itself.
          //  - mdLead: the spaces between the container's content column and
          //    the marker (0-3). Kept on a split, like the gap.
          //  - mdGap: the spaces after the marker (1-4).
          //  - mdOrdinal: an ordered item's digits as written (`01`, `1` in
          //    `1. 1. 1.`). Bookkeeping: pm-probe.ts ignores it, the list's
          //    `start` carries the meaning.
          //  - checked: a task item's state, null for a plain item.
          //  - mdCheckbox: the exact `[ ]` / `[x]` / `[X]` bytes.
          //  - mdCheckboxGap: the whitespace between `]` and the content.
          mdLead: { default: "", rendered: false, keepOnSplit: true },
          mdGap: { default: " ", rendered: false, keepOnSplit: true },
          mdOrdinal: { default: null, rendered: false, keepOnSplit: false },
          checked: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => {
              const value = element.getAttribute("data-checked");
              return value === "true" ? true : value === "false" ? false : null;
            },
            renderHTML: (attrs: Record<string, unknown>) =>
              typeof attrs["checked"] === "boolean" ? { "data-checked": String(attrs["checked"]) } : {},
          },
          mdCheckbox: { default: null, rendered: false, keepOnSplit: false },
          mdCheckboxGap: { default: " ", rendered: false, keepOnSplit: false },
        },
      },
      {
        // Issue #760: pins a top-level block to the pre-#760 serializer (no
        // continuation-line or link-label escape relaxation, `marks[0]` mark
        // grouping). md-to-pm.ts sets it only on a block that serializer
        // reproduces and the current one does not, such as escapes an earlier
        // Edit save wrote (`a\n5\. b`, `\#707`, `[a\_b](u)`). See
        // pm-block-serialize.ts's LEGACY_SERIALIZATION_ATTR.
        types: ["paragraph", "heading", "blockquote", "bulletList", "orderedList"],
        attributes: {
          mdLegacySerialization: { default: false, rendered: false },
        },
      },
    ];
  },
});

/**
 * All Tiptap extensions for the Phase 2a projection schema (StarterKit-curated
 * + OpaqueBlock). `tables: false` leaves the GFM table nodes out, so every
 * table projects as an island (a headless parse that wants the pre-#1172
 * projection; both live PM modes keep them in).
 */
export function pmExtensions(options: { tables?: boolean } = {}): AnyExtension[] {
  const tables = options.tables ?? true;
  return [
    StarterKit.configure({
      // Matches the pm-editor.tsx scaffold's curation exactly — keep these
      // two in sync if either changes.
      codeBlock: false,
      horizontalRule: false,
      underline: false,
      strike: false,
      dropcursor: false,
      gapcursor: false,
      listKeymap: false,
      // Disabled here and re-registered below as SuggestCompatibleCode: the
      // bundled Code mark's `excludes: "_"` silently drops suggestIns /
      // suggestDel when addMark'd onto code-span text (see comment above).
      code: false,
      // STORY-009: StarterKit v3 bundles @tiptap/extension-link (kept
      // enabled — md-to-pm.ts's convertInlines already parses `[text](url)`
      // into `schema.marks.link` and pm-block-serialize.ts already emits it
      // back). Its default `openOnClick: true` would navigate the browser on
      // a plain click inside the live editor; this projection's click
      // affordance is "edit", never "navigate" (matches EditorSurface's
      // onLinkClick convention in code view), so it's turned off here.
      link: {
        openOnClick: false,
        shouldAutoLink: shouldAutoLinkExplicitUrl,
      },
    }),
    // #1456: a caret right after a GFM autolink literal types outside it.
    // Plugin-only — adds nothing to the schema.
    LiteralAutolinkEdge,
    // #1456: ranked before `code`, so a strike and a code span over the same
    // text group strike-outside (pm-block-serialize.ts `groupInlines` writes a
    // `code` run as a leaf).
    StrikeMark,
    SuggestCompatibleCode,
    OpaqueBlock,
    // #1451 U1b: a progressive parse's not-yet-projected block.
    PendingBlock,
    // Issue #760: an editable rule atom carrying its verbatim line.
    ThematicBreakNode,
    // #1458: an editable top-level code block carrying its fence bytes.
    CodeBlockNode,
    // #1457: a code block inside a list item, read-only.
    ListCodeBlockNode,
    // #1459: a document's leading YAML frontmatter, a read-only atom.
    FrontmatterNode,
    MarkerChip,
    ImageNode,
    // #1456: an inline HTML token, as an atom holding its bytes.
    HtmlInline,
    // #1456: such a token holding `|` or `\` cannot enter a table cell. Plugin-only.
    HtmlInlineCellGuard,
    // #1172 Unit 4: GFM tables as real table nodes.
    ...(tables ? [TableNode, TableRowNode, TableHeaderCellNode, TableCellNode, TableRoles] : []),
    MarkdownStyleAttributes,
    // #1476: entering Read re-derives an edited list item's display-only
    // `mdItemLoose` from its bytes. Plugin-only — adds nothing to the schema.
    ItemLooseRefresh,
    TrailingWhitespaceOwnership,
    // Phase 2b: only ever created by the suggest-capture plugins for a
    // not-yet-submitted type-over edit; always stripped before serialization.
    SuggestIns,
    SuggestDel,
    // Issue #436: re-read a typed-into paragraph's DOM without turning its
    // source soft wraps ("\n" text) into hardBreak nodes. Plugin-only — adds
    // nothing to the schema.
    SourceFaithfulDomParser,
    // Issue #1180: undo the "\n"-to-hardBreak conversions ProseMirror's
    // join() appends when two paragraphs are joined (Enter then Backspace,
    // Delete), and keep a soft wrap an Enter split at out of both fragments'
    // text (restoring it on the rejoin), so a split-then-rejoin saves the
    // source soft wraps verbatim. Its one schema addition is the paragraph's
    // `mdSoftWrapBefore` attribute above.
    SoftWrapJoinGuard,
    // Issue #466: display those same "\n" soft wraps as a space (a decoration
    // plus a styles.css rule) so Edit/Suggest reflow a paragraph the way Read
    // mode does. Plugin-only — adds nothing to the schema, changes no bytes.
    SoftWrapDisplay,
  ];
}

/** Build the ProseMirror Schema from pmExtensions() — usable headless (no DOM). */
export function buildPmSchema(options: { tables?: boolean } = {}): Schema {
  return getSchema(pmExtensions(options));
}

/**
 * Lezer top-level block kinds (see block-model.ts) that md-to-pm.ts attempts
 * to convert to real editable PM nodes. Anything else — and anything in this
 * set that fails conversion — becomes an OpaqueBlock.
 */
export const EDITABLE_KINDS: ReadonlySet<string> = new Set([
  "Paragraph",
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
  "SetextHeading1",
  "SetextHeading2",
  "Blockquote",
  "BulletList",
  "OrderedList",
  // Issue #760 (D2): a rule that micromark also reads as exactly one
  // `thematicBreak` becomes the ThematicBreakNode atom.
  "HorizontalRule",
  // #1458: a code block that micromark also reads as exactly one top-level
  // `code` becomes the CodeBlockNode (md-to-pm.ts `convertCodeBlock`).
  "FencedCode",
  "CodeBlock",
]);
