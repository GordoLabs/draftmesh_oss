// Issue #883 (spec D5, G2): autodetected references on the Edit / Suggest
// (ProseMirror) surfaces, as DISPLAY DECORATIONS — never a mark, never a
// change to the PM document. Adding detection to the PM parse, or emitting
// link marks, would turn ordinary paragraphs into opaque islands and write
// links nobody typed into the file (#656); a `Decoration.inline` is view-only
// state, so serialisation — and therefore the file on disk — is untouched.
//
// The same tokenizer and resolver as every other surface decide what is a
// reference: a document token decorates only when the resolver names a
// listed document (D2); a GitHub token when its repository is explicit or
// the document's default repository resolves (D4).
//
// The plugin's click handler also closes G2: an EXPLICIT link mark is
// followable under the same rule. View and Suggest → a plain click follows;
// Edit → a plain click places the caret and only ⌘-click (Ctrl-click off a
// Mac) follows. #1460 U4: the mode is read live (`getMode`), since one editor
// serves every mode; a mode change re-titles the decorations in place.
import { Extension } from "@tiptap/core";
import type { AnyExtension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { detectMac } from "../../ui/document-commands";
import { docRefHref } from "../../ui/doc-links";
import { stripMarkersForRender } from "../../ui/markdown-strip";
import { defaultRepoForMarkdown, type DocRefResolver } from "../../workspaces/doc-ref-resolver";
import { GITHUB_ISSUE_URL, tokenizeReferences } from "../../workspaces/doc-ref-tokenizer";
import { pmModeChange } from "./pm-mode";

export type PmDocRefMode = "view" | "edit" | "suggest";

export interface PmDocRefOptions {
  /** The live resolver (null while the document list is not loaded). Read on
   *  every recompute; call {@link refreshPmDocRefs} after it changes. */
  getResolver: () => DocRefResolver | null;
  /** The current document's workspace path (relative references resolve
   *  against its folder); null → no document reference resolves. */
  getFromDocPath: () => string | null;
  /** The markdown the doc was projected from — the default repository (D4)
   *  is inferred from it exactly as the rendered surfaces infer it. */
  getSource: () => string;
  /** Construction-time: View and Suggest follow on a plain click, Edit on ⌘/Ctrl. Ignored when `getMode` is given. */
  mode?: PmDocRefMode;
  /** #1460 U4: the live mode, read on every click and recompute. Takes precedence over `mode`; defaults to "edit". */
  getMode?: () => PmDocRefMode;
  /** Follow `href`. `false` means "not handled" — the click then falls
   *  through to ProseMirror (the caret lands) and the browser default. */
  onFollowLink: (href: string) => boolean | void;
  /** Defaults to {@link detectMac}; injectable for tests. */
  isMac?: boolean;
}

/** The CSS class every reference decoration carries. */
export const PM_AUTOLINK_CLASS = "dm-autolink";
/** The attribute carrying the decoration's target href. */
export const PM_AUTOLINK_HREF_ATTR = "data-dm-ref-href";

interface RefDecorSpec {
  dmRefHref: string;
}

interface PluginState {
  set: DecorationSet;
  /** The default-repo inputs the set was computed under — a change rebuilds. */
  repoKey: string;
}

const dmReferencesKey = new PluginKey<PluginState>("dmReferences");
const REFRESH = "refresh";

type Repo = { owner: string; repo: string } | null;

interface Ctx {
  resolver: DocRefResolver | null;
  fromDocPath: string | null;
  defaultRepo: Repo;
  title: string;
}

/** Marks that end a reference run: text inside them is never a reference. */
const EXCLUDED_MARKS = new Set(["link", "code"]);

function eligibleText(node: PMNode): boolean {
  return node.isText && !node.marks.some((m) => EXCLUDED_MARKS.has(m.type.name));
}

/**
 * Decorations for one textblock at `pos`. Adjacent eligible text nodes form
 * one run (a bold/italic or pending-suggestion boundary must not split
 * `notes.md`); a link or code mark, an atom (marker chip, image) or a hard
 * break ends it. A run's characters map one-to-one onto PM positions.
 */
function decorateBlock(node: PMNode, pos: number, ctx: Ctx, out: Decoration[]): void {
  if (node.type.spec.code === true) return;
  let runText = "";
  let runStart = -1;
  const flush = (): void => {
    if (runStart !== -1 && runText !== "") {
      for (const token of tokenizeReferences(runText)) {
        let href: string | null = null;
        if (token.kind === "doc") {
          if (ctx.resolver === null || ctx.fromDocPath === null) continue;
          const resolved = ctx.resolver.resolveDoc(ctx.fromDocPath, { path: token.path });
          if (resolved === null) continue;
          href = docRefHref(resolved, token.fragment);
        } else {
          const owner = token.owner ?? ctx.defaultRepo?.owner;
          const repo = token.repo ?? ctx.defaultRepo?.repo;
          if (owner === undefined || repo === undefined) continue;
          href = GITHUB_ISSUE_URL(owner, repo, token.number);
        }
        const spec: RefDecorSpec = { dmRefHref: href };
        out.push(
          Decoration.inline(
            runStart + token.start,
            runStart + token.end,
            { class: PM_AUTOLINK_CLASS, [PM_AUTOLINK_HREF_ATTR]: href, title: ctx.title },
            spec
          )
        );
      }
    }
    runText = "";
    runStart = -1;
  };
  node.forEach((child, offset) => {
    const childPos = pos + 1 + offset;
    if (eligibleText(child)) {
      if (runStart === -1) runStart = childPos;
      runText += child.text ?? "";
      return;
    }
    flush();
  });
  flush();
}

function decorateAll(doc: PMNode, ctx: Ctx): DecorationSet {
  const out: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    decorateBlock(node, pos, ctx, out);
    return false;
  });
  return DecorationSet.create(doc, out);
}

/** Every changed range of `tr`, in the coordinates of `tr.doc`. */
function changedRanges(tr: Transaction): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const maps = tr.mapping.maps;
  maps.forEach((map, i) => {
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      let from = newStart;
      let to = newEnd;
      for (let j = i + 1; j < maps.length; j++) {
        from = maps[j]!.map(from, -1);
        to = maps[j]!.map(to, 1);
      }
      ranges.push([Math.min(from, to), Math.max(from, to)]);
    });
  });
  return ranges;
}

export function pmDocRefsPlugin(options: PmDocRefOptions): Plugin<PluginState> {
  const isMac = options.isMac ?? detectMac();
  const modeNow = (): PmDocRefMode => options.getMode?.() ?? options.mode ?? "edit";
  const titleNow = (): string => (modeNow() !== "edit" ? "Open" : isMac ? "⌘-click to open" : "Ctrl-click to open");

  // The default repository, inferred once per projected source (D4) over the
  // MARKER-STRIPPED text, exactly as the View surface and ProseMarkdown do.
  let repoSource: string | null = null;
  let repoFromSource: Repo = null;
  const sourceRepo = (): Repo => {
    const source = options.getSource();
    if (source !== repoSource) {
      repoSource = source;
      try {
        repoFromSource = defaultRepoForMarkdown(stripMarkersForRender(source).text);
      } catch {
        repoFromSource = null; // an enhancement — never a reason not to paint
      }
    }
    return repoFromSource;
  };

  const context = (): Ctx => {
    const resolver = options.getResolver();
    return {
      resolver,
      fromDocPath: options.getFromDocPath(),
      defaultRepo: sourceRepo() ?? resolver?.defaultRepo ?? null,
      title: titleNow(),
    };
  };
  // The title is part of the key: a mode change that re-titles rebuilds.
  const keyOf = (ctx: Ctx): string =>
    `${ctx.title}\n${ctx.defaultRepo === null ? "" : `${ctx.defaultRepo.owner}/${ctx.defaultRepo.repo}`}`;

  // Set by a followed click (mouseup), consumed by the `click` that follows
  // it: ProseMirror's preventDefault lands on mouseup, which does not cancel
  // the browser's own activation of an `<a>` (a ⌘-click opening a tab, or a
  // read-only surface navigating this one).
  let followedClick = false;

  const hrefAt = (view: EditorView, pos: number, event: MouseEvent): string | null => {
    const target = event.target;
    if (target instanceof Element && view.dom.contains(target) && target !== view.dom) {
      // In a real browser the event target says exactly what was clicked.
      const deco = target.closest(`[${PM_AUTOLINK_HREF_ATTR}]`);
      if (deco !== null && view.dom.contains(deco)) return deco.getAttribute(PM_AUTOLINK_HREF_ATTR);
      const anchor = target.closest("a[href]");
      if (anchor !== null && view.dom.contains(anchor)) return anchor.getAttribute("href");
      return null;
    }
    // No element target (a synthetic event): resolve from the position. A
    // click on a token's last character can round to its end, so the range
    // is inclusive; two tokens are never adjacent.
    const state = dmReferencesKey.getState(view.state);
    const hit = state?.set.find(pos, pos).find((d) => d.from <= pos && pos <= d.to);
    if (hit !== undefined) return (hit.spec as RefDecorSpec).dmRefHref;
    const { doc } = view.state;
    if (pos < 0 || pos > doc.content.size) return null;
    const $pos = doc.resolve(pos);
    for (const node of [$pos.nodeAfter, $pos.nodeBefore]) {
      const link = node?.marks.find((m) => m.type.name === "link");
      const href = link?.attrs["href"];
      if (typeof href === "string" && href !== "") return href;
    }
    return null;
  };

  return new Plugin<PluginState>({
    key: dmReferencesKey,
    state: {
      init: (_config, state) => {
        const ctx = context();
        return { set: decorateAll(state.doc, ctx), repoKey: keyOf(ctx) };
      },
      apply(tr, prev, _oldState, newState) {
        const refresh = tr.getMeta(dmReferencesKey) === REFRESH;
        // A mode change re-titles through the key comparison below.
        if (!refresh && !tr.docChanged && pmModeChange(tr) === null) return prev;
        const ctx = context();
        const repoKey = keyOf(ctx);
        if (refresh || repoKey !== prev.repoKey) {
          return { set: decorateAll(newState.doc, ctx), repoKey };
        }
        // Re-tokenize only the textblocks the transaction touched.
        const doc = newState.doc;
        let set = prev.set.map(tr.mapping, doc);
        const seen = new Set<number>();
        const fresh: Decoration[] = [];
        for (const [from, to] of changedRanges(tr)) {
          const lo = Math.max(0, from - 1);
          const hi = Math.min(doc.content.size, to + 1);
          doc.nodesBetween(lo, hi, (node, pos) => {
            if (!node.isTextblock) return true;
            if (!seen.has(pos)) {
              seen.add(pos);
              set = set.remove(set.find(pos, pos + node.nodeSize));
              decorateBlock(node, pos, ctx, fresh);
            }
            return false;
          });
        }
        return { set: fresh.length > 0 ? set.add(doc, fresh) : set, repoKey };
      },
    },
    props: {
      decorations(state: EditorState) {
        return dmReferencesKey.getState(state)?.set;
      },
      handleClick(view, pos, event) {
        if (event.button !== 0) return false;
        const modifier = isMac ? event.metaKey : event.ctrlKey;
        if (modeNow() === "edit" && !modifier) return false;
        const href = hrefAt(view, pos, event);
        if (href === null) return false;
        if (options.onFollowLink(href) === false) return false;
        followedClick = true;
        return true;
      },
      handleDOMEvents: {
        mousedown() {
          followedClick = false;
          return false;
        },
        click(view, event) {
          if (followedClick) {
            followedClick = false;
            event.preventDefault();
            return false;
          }
          // #1460 U4: a click no mouseup of ours preceded — a keyboard
          // activation of a focused link, or a synthetic click — follows here,
          // under the same mode rule as `handleClick`. On Read this is what
          // keeps an `<a href>` in the read-only surface from navigating the
          // whole tab away (the rendered CodeMirror surface followed links on
          // `click` the same way).
          if (event.button !== 0 || event.defaultPrevented) return false;
          const modifier = isMac ? event.metaKey : event.ctrlKey;
          if (modeNow() === "edit" && !modifier) return false;
          const target = event.target;
          if (!(target instanceof Element) || !view.dom.contains(target) || target === view.dom) return false;
          const href = hrefAt(view, -1, event);
          if (href === null) return false;
          if (options.onFollowLink(href) === false) return false;
          event.preventDefault();
          return true;
        },
      },
    },
  });
}

/** The Tiptap wrapper — configured per mount by pm-editor.tsx. */
export function pmDocRefExtension(options: PmDocRefOptions): AnyExtension {
  return Extension.create({
    name: "dmReferences",
    addProseMirrorPlugins() {
      return [pmDocRefsPlugin(options)];
    },
  });
}

/** Recompute every reference decoration — after the resolver or the
 *  document path changed. A doc-unchanged, selection-preserving transaction,
 *  so it is safe under suggest capture (nothing for capture to intercept). */
export function refreshPmDocRefs(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(dmReferencesKey, REFRESH));
}

/** The current reference decorations (test / inspection seam). */
export function pmDocRefDecorations(state: EditorState): Decoration[] {
  return dmReferencesKey.getState(state)?.set.find() ?? [];
}
