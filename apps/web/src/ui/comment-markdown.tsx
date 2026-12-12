// CommentMarkdown — markdown rendering for AGENT-AUTHORED COMMENT BODIES.
//
// Agent-authored comments arrive as full markdown: bold, lists, fenced code,
// links, tables, blockquotes — and, unlike document prose, they may legitimately
// carry small amounts of inline HTML. This component is the ONE place in the app
// where raw HTML in markdown is turned into live elements.
//
// SANITIZATION DESIGN
// -------------------
//   markdown string
//     → mdast (remark, + remark-gfm for tables/strikethrough/task-lists)
//     → hast
//     → rehype-raw     : re-parses `html` nodes into real hast element nodes
//     → rehype-sanitize: prunes that hast against an ALLOWLIST schema
//     → React elements (react-markdown maps hast → JSX; no innerHTML)
//
// The order is load-bearing: rehype-raw MUST run before rehype-sanitize, so
// that everything raw-HTML produces is subject to the allowlist. There is no
// `dangerouslySetInnerHTML` in this file — never dangerouslySetInnerHTML. The
// sanitizer works on the tree, not on a string, so nothing is ever handed to the
// DOM as markup. (react-markdown's hast→JSX bridge does reach for
// `dangerouslySetInnerHTML` in exactly one case: `style` and `script` elements,
// whose children React cannot represent. That branch is unreachable here because
// the allowlist drops both tags before the bridge sees them — which is why
// `style` and `script` must NEVER be added to `tagNames`.)
//
// The schema is `defaultSchema` from rehype-sanitize (a GitHub-comment-shaped
// allowlist), with its `attributes` map taken AS-IS. In particular `className`
// is NOT widened: `defaultSchema.attributes.code` already carries
// `["className", /^language-./]`, which is exactly what a fenced block needs,
// and every other element's class attribute stays disallowed. Widening it —
// e.g. an unrestricted `className` on `span` — would let a comment author paste
// arbitrary utility classes from the app's own Tailwind bundle (`fixed inset-0
// z-50` yields a full-viewport clickable overlay), so treat any `className`
// entry added here as a UI-redress hole, not a styling convenience.
//
// Disallowed elements are UNWRAPPED, not deleted: hast-util-sanitize removes
// the element and KEEPS its children, except for the tags named in `strip`.
// `defaultSchema.strip` is `["script"]` alone, which would leave a `<style>`
// block's CSS source rendered as visible comment text — so `style` is appended
// to `strip` below. Everything else outside the allowlist (`<iframe>`,
// `<object>`, `<form>`, …) is unwrapped, which is harmless: they carry no text
// of their own. Every event-handler attribute (`onerror`, `onclick`, …) is gone
// because the `attributes` allowlist is positive, and `javascript:`/`data:`
// hrefs are dropped by the schema's protocol rules. HTML comments are dropped
// too (`allowComments` is not enabled), so a `<!-- @draftmesh{…} -->` envelope
// pasted into a comment body renders as nothing rather than leaking marker
// syntax.
//
// SCOPE RULE — READ BEFORE COPYING THIS FILE
// ------------------------------------------
// rehype-raw is used HERE AND NOWHERE ELSE. The document render surfaces
// (`ui/markdown-view.tsx` ProseMarkdown, and its consumers
// `editor/block-render.ts`, `editor/pm/pm-islands.ts`)
// render to an HTML STRING that is then assigned via innerHTML into
// ProseMirror islands; they rely on `skipHtml` to drop every html node before it
// can reach that path. Do not add rehype-raw to them, and do not factor the
// plugin arrays here into something they share.

import type { ElementType, JSX, ReactElement, ReactNode } from "react";
import { Children, cloneElement, isValidElement, memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import type { Components, Options as MarkdownOptions } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import type { Options as SanitizeSchema } from "rehype-sanitize";
import type { PrincipalRef } from "@draftmesh/contracts";
import { DmLink, InertImage } from "./markdown-view";

/**
 * defaultSchema, with `<style>` moved from "unwrap" to "strip".
 *
 * The `attributes` map is untouched — see the header note: `code` already
 * allows `className` restricted to `/^language-./`, and no other element may
 * carry a class. `strip` is the ONLY extension: without it a `<style>` element
 * is unwrapped and its CSS source text ends up on screen as comment prose.
 *
 * Built as a NEW object — `defaultSchema` is a module singleton shared with any
 * other consumer of rehype-sanitize, so it is spread, never mutated.
 */
const commentSchema: SanitizeSchema = {
  ...defaultSchema,
  strip: [...(defaultSchema.strip ?? []), "style"],
};

/**
 * Issue #501: the plugin chains at MODULE scope, so every render hands
 * react-markdown the same arrays. These are CommentMarkdown's own — the scope
 * rule above still holds: never share them with the document renderers.
 *
 * rehypeRaw FIRST (raw html → hast elements), THEN rehypeSanitize (allowlist
 * prune). Reversing these would sanitize before the raw HTML existed as nodes,
 * i.e. not at all.
 */
const REMARK_PLUGINS: NonNullable<MarkdownOptions["remarkPlugins"]> = [remarkGfm];
const REHYPE_PLUGINS: NonNullable<MarkdownOptions["rehypePlugins"]> = [
  rehypeRaw,
  [rehypeSanitize, commentSchema],
];

// ---------------------------------------------------------------------------
// Inline mention pills (comment-mentions D7).
//
// A "@Name" run in the RENDERED text is wrapped in a styled span for each ref
// in the `mentions` prop. This is a COMPONENTS OVERRIDE over post-sanitize
// React children — the sanitizer schema above is untouched, no raw HTML is
// introduced, and the pill span is a React element carrying only a class.
// ---------------------------------------------------------------------------

/** Same name-continuation class extractMentionRefs uses for its boundary. */
const NAME_CONTINUES = /[\p{L}\p{N}_-]/u;

/**
 * Split one text run into plain strings and pill spans. A pill starts at an
 * "@" at start-of-run or after whitespace, and covers the longest mention name
 * (case-insensitive) that ends at a word boundary — mirroring
 * extractMentionRefs, so what got extracted is what gets highlighted (incl.
 * multi-word names). The on-screen casing is the author's, not the ref's.
 */
/**
 * One highlightable mention name, and whether it names anyone DraftMesh can
 * route to (issue #438). A ref with a principal id or a group id is routed —
 * the email and agent rails can reach it. A name-only ref (a typed name that
 * matched nobody, or a name-only ref an agent wrote) is recorded on the marker
 * but no email rail can route it, so its pill must not look like a delivered
 * one.
 */
interface MentionName {
  name: string;
  routed: boolean;
}

/**
 * The unrouted pill's title — the one place this wording lives. It says what
 * is true on every host: the ref carries no account, so no email rail can
 * route it. It deliberately does NOT say "nobody sees it": a name-only ref can
 * still reach the Inbox of someone whose name it matches (issue #210), and
 * "not delivered anywhere" would be the same overclaim pointing the other way.
 */
export const UNROUTED_MENTION_TITLE = "Not delivered by email — not linked to an account";

function isRoutedRef(ref: PrincipalRef): boolean {
  return (
    (typeof ref.principalId === "string" && ref.principalId !== "") ||
    (typeof ref.groupId === "string" && ref.groupId !== "")
  );
}

function wrapMentionRuns(text: string, names: MentionName[], keyPrefix: string): ReactNode {
  const out: ReactNode[] = [];
  let plainStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@") continue;
    if (i > 0 && !/\s/.test(text[i - 1]!)) continue;
    const rest = text.slice(i + 1);
    const match = names.find(({ name }) => {
      if (!rest.toLowerCase().startsWith(name.toLowerCase())) return false;
      const next = rest[name.length];
      return next === undefined || !NAME_CONTINUES.test(next);
    });
    if (match === undefined) continue;
    if (i > plainStart) out.push(text.slice(plainStart, i));
    const run = text.slice(i, i + 1 + match.name.length);
    out.push(
      match.routed ? (
        <span key={`${keyPrefix}-${i}`} className="dm-mention-pill" data-dm-mention-pill>
          {run}
        </span>
      ) : (
        <span
          key={`${keyPrefix}-${i}`}
          className="dm-mention-pill dm-mention-pill-unrouted"
          data-dm-mention-pill
          data-dm-mention-unrouted
          title={UNROUTED_MENTION_TITLE}
          aria-description={UNROUTED_MENTION_TITLE}
        >
          {run}
        </span>
      )
    );
    plainStart = i + 1 + match.name.length;
    i = plainStart - 1;
  }
  if (out.length === 0) return text;
  if (plainStart < text.length) out.push(text.slice(plainStart));
  return out;
}

/**
 * Recursively wrap "@Name" runs in a rendered subtree. Descends only into
 * PLAIN host elements (strong/em/del/span…): `code`/`pre`/`a` are skipped so a
 * mention inside code or a link is never highlighted, and any component
 * element (DmLink, a nested overridden block) is left to render — and
 * highlight — itself, which also prevents double-wrapping.
 */
function highlightMentions(node: ReactNode, names: MentionName[], keyPrefix: string): ReactNode {
  if (typeof node === "string") return wrapMentionRuns(node, names, keyPrefix);
  if (Array.isArray(node)) {
    return Children.map(node, (child, idx) =>
      highlightMentions(child, names, `${keyPrefix}-${idx}`)
    );
  }
  if (isValidElement(node)) {
    if (typeof node.type !== "string") return node;
    if (node.type === "code" || node.type === "pre" || node.type === "a") return node;
    const el = node as ReactElement<{ children?: ReactNode }>;
    return cloneElement(el, {}, highlightMentions(el.props.children, names, `${keyPrefix}-c`));
  }
  return node;
}

/** The text-bearing block tags whose subtrees get the pill treatment. */
const MENTION_BLOCK_TAGS = ["p", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"] as const;
type MentionBlockTag = (typeof MENTION_BLOCK_TAGS)[number];

/**
 * The distinct highlightable names in `mentions`, longest first.
 *
 * Longest-first, like extractMentionRefs' sort — "@Sasha Harper" must not
 * stop at a shorter "@Sasha".
 *
 * One entry per distinct name (case-insensitive): if any ref by that name is
 * routed, the pill is — the run cannot say which of two same-named refs the
 * author meant, and "delivered" is the claim the routed ref makes true.
 */
function mentionNames(mentions: readonly PrincipalRef[]): MentionName[] {
  const byName = new Map<string, MentionName>();
  for (const ref of mentions) {
    if (ref.name === "") continue;
    const key = ref.name.toLowerCase();
    const prior = byName.get(key);
    const routed = isRoutedRef(ref);
    if (prior === undefined) byName.set(key, { name: ref.name, routed });
    else if (routed) prior.routed = true;
  }
  return [...byName.values()].sort((a, b) => b.name.length - a.name.length);
}

/**
 * Issue #501: the memo key for {@link buildMentionComponents} — everything the
 * built components read (each name, its casing, and whether it is routed), and
 * nothing else. Two `mentions` arrays that differ only in ids that do not
 * change routedness, or in order, build identical components.
 */
function mentionNamesKey(names: readonly MentionName[]): string {
  return JSON.stringify(names.map((n) => [n.name, n.routed]));
}

/** Issue #501: the component map for a body with no mention pills. One
 *  module-level object, so every mention-free body hands react-markdown the
 *  same `components` identity on every render. */
const PLAIN_COMPONENTS: Components = { a: DmLink };

/** Issue #762: the same, with images rendered as the inert `[image: alt]`
 *  placeholder (opt-in `inertImages`). Module-level for the same identity
 *  reason as PLAIN_COMPONENTS. */
const INERT_PLAIN: Components = { a: DmLink, img: InertImage };

function buildMentionComponents(names: MentionName[], inertImages = false): Components {
  if (names.length === 0) return inertImages ? INERT_PLAIN : PLAIN_COMPONENTS;
  const components: Components = inertImages ? { a: DmLink, img: InertImage } : { a: DmLink };

  // Declared props are the two this override reads; the runtime object carries
  // the tag's full attribute set, recovered by the cast so `rest` (className
  // on code fences, align on GFM cells, …) still reaches the element.
  function mentionBlock(tag: MentionBlockTag) {
    return function MentionBlock(props: { node?: unknown; children?: ReactNode }): JSX.Element {
      const { node: _node, children, ...rest } = props as { node?: unknown; children?: ReactNode } & Record<
        string,
        unknown
      >;
      const Tag = tag as ElementType;
      return <Tag {...rest}>{highlightMentions(children, names, tag)}</Tag>;
    };
  }
  for (const tag of MENTION_BLOCK_TAGS) {
    // One correlated write per union arm — the loop variable's union defeats
    // TS's index-write check, so the value is built per-tag and cast once.
    (components as Record<MentionBlockTag, unknown>)[tag] = mentionBlock(tag);
  }
  return components;
}

/**
 * Render an agent- or human-authored comment body as markdown.
 *
 * Output is wrapped in a `.prose-comment` div — a compact typography scope
 * (see styles.css) sized for the small chip/sheet bodies these comments live in,
 * with code blocks capped and scrollable so a long fence cannot blow up a chip.
 *
 * `mentions` (optional): the thread's structured mention refs; each "@Name"
 * text run matching one is wrapped in a `.dm-mention-pill` span. A name-only
 * ref (no principal or group id) also gets `.dm-mention-pill-unrouted` and a
 * "Not delivered by email" title: it is recorded but no email rail can route
 * it (issue #438).
 * Display only — the refs are hints, never logic.
 *
 * `inertImages` (optional, default off — issue #762): every image, markdown or
 * sanitized raw `<img>`, renders as an inert `[image: alt]` placeholder and is
 * never fetched. A suggestion's reason passes it (rendering the reason as
 * markdown must not add a remote-image fetch); comment bodies do not, and the
 * sanitizer schema is the same either way.
 */
function CommentMarkdownImpl(props: {
  content: string;
  mentions?: PrincipalRef[];
  inertImages?: boolean;
}): JSX.Element {
  // Issue #501: built once per distinct NAME SET, not once per render. The
  // mention-block overrides are component TYPES to react-markdown; a fresh
  // function per render is a different type, so React unmounted and rebuilt
  // every <p>/<li> of a body carrying an @mention on every parent render. Keyed
  // on the names (and their routedness) rather than the array's identity, so a
  // reload that hands back an equal `mentions` array keeps the DOM too.
  const names = mentionNames(props.mentions ?? []);
  const namesKey = mentionNamesKey(names);
  const inertImages = props.inertImages === true;
  const components = useMemo(
    () => buildMentionComponents(names, inertImages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `names` is fully described by `namesKey`
    [namesKey, inertImages]
  );
  return (
    <div className="prose-comment" data-dm-comment-markdown>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
      >
        {props.content}
      </ReactMarkdown>
    </div>
  );
}

/**
 * Issue #501: memoized — a keystroke in the document re-renders DocumentView,
 * and every open comment body used to go back through the whole
 * remark → rehype → sanitize pipeline with it. Default shallow compare: the
 * output is a pure function of `content` and `mentions`, and a changed body or
 * a changed mention array is a changed prop.
 */
export const CommentMarkdown = memo(CommentMarkdownImpl);
