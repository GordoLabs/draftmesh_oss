// Issue #605 part 2: the "/" Insert block menu on the Editing surface.
//
// "/" typed at the start of a paragraph, or right after whitespace, opens the
// menu; "and/or", "1/2" and "x/y" never do. Typing filters it, ArrowUp/Down
// move the active item, Enter/Tab insert it (removing the "/query" text), and
// Escape closes it, leaving the literal "/query" in place — it does not reopen
// until a NEW "/" is typed. Mounted by pm-editor.tsx in Editing only, never
// on the suggest-capture surface.
//
// Scope: Heading 1-3, Bulleted list, Numbered list, Quote, Code block (#1485:
// a top-level paragraph only, and only one holding nothing code would drop;
// pm-code-block-create.ts `canTurnIntoCodeBlock`). OMITTED on purpose:
//   - Checklist: the schema has no task list / task item node and the Tiptap
//     extension for one is not installed.
//
// Known follow-up (not fixed here; md-to-pm.ts is out of scope): an EMPTY
// inserted block serializes as "##", "-", "1." or ">". Re-parsed, an empty
// heading stays a heading, but an empty list or quote re-parses as an
// opaqueBlock island. ProseMirror is the model while mounted (#1461 U5), so
// this only bites on a later re-projection (an adopt, a Code round trip) or a
// reopen while the block is still empty.
import { Extension, type Editor } from "@tiptap/core";
import { setBlockType } from "@tiptap/pm/commands";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { canTurnIntoCodeBlock, turnIntoCodeBlock } from "./pm-code-block-create";

/** Placeholder for a leaf node inside `textBetween` — never a real "/" or whitespace. */
const LEAF = "\uFFFC";

export type SlashItemId = "heading1" | "heading2" | "heading3" | "bulletList" | "orderedList" | "blockquote" | "codeBlock";

export interface SlashItem {
  readonly id: SlashItemId;
  readonly label: string;
  readonly aliases: readonly string[];
}

export const SLASH_ITEMS: readonly SlashItem[] = [
  { id: "heading1", label: "Heading 1", aliases: ["h1", "heading", "title"] },
  { id: "heading2", label: "Heading 2", aliases: ["h2", "heading", "subtitle"] },
  { id: "heading3", label: "Heading 3", aliases: ["h3", "heading"] },
  { id: "bulletList", label: "Bulleted list", aliases: ["ul", "bullet", "list", "unordered"] },
  { id: "orderedList", label: "Numbered list", aliases: ["ol", "number", "list", "ordered"] },
  { id: "blockquote", label: "Quote", aliases: ["quote", "blockquote"] },
  { id: "codeBlock", label: "Code block", aliases: ["code", "codeblock", "fence", "pre"] },
];

/** Case-insensitive prefix match against the label, its words, and the aliases. */
export function slashItemMatches(item: SlashItem, query: string): boolean {
  const q = query.replace(/\u00a0/g, " ").toLowerCase();
  if (q === "") return true;
  const label = item.label.toLowerCase();
  const candidates = [label, label.replace(/\s+/g, ""), ...label.split(/\s+/), ...item.aliases];
  return candidates.some((c) => c.startsWith(q));
}

export function filterSlashItems(items: readonly SlashItem[], query: string): SlashItem[] {
  return items.filter((item) => slashItemMatches(item, query));
}

interface SlashActive {
  readonly active: true;
  /** Position of the "/" character. */
  readonly from: number;
  readonly query: string;
  readonly index: number;
  /** Items that can apply where the menu opened (decided once, at open). */
  readonly allowed: readonly SlashItem[];
  /** `allowed` filtered by `query` — never empty while active. */
  readonly matches: readonly SlashItem[];
}
type SlashPluginState = SlashActive | { readonly active: false };
const INACTIVE: SlashPluginState = { active: false };
type SlashMeta = { open: { pos: number; allowed: readonly SlashItem[] } } | { index: number } | { close: true };

export const slashMenuKey = new PluginKey<SlashPluginState>("dmSlashMenu");

export interface SlashMenuSnapshot {
  readonly from: number;
  readonly query: string;
  readonly index: number;
  readonly items: readonly SlashItem[];
}

export interface PmSlashMenuOptions {
  /** Called from the plugin view's update hook, only when the menu state changes. */
  onChange?: (snapshot: SlashMenuSnapshot | null) => void;
  /** #1460 U4: whether the menu may open right now (Edit mode); omitted = always. Read on every event. */
  isEnabled?: () => boolean;
}

function snapshotOf(state: SlashPluginState | undefined): SlashMenuSnapshot | null {
  if (state === undefined || !state.active) return null;
  return { from: state.from, query: state.query, index: state.index, items: state.matches };
}

export function getSlashMenuState(editorState: EditorState): SlashMenuSnapshot | null {
  return snapshotOf(slashMenuKey.getState(editorState));
}

function insideList(state: EditorState, pos: number): boolean {
  const $pos = state.doc.resolve(pos);
  for (let d = $pos.depth; d > 0; d--) {
    const name = $pos.node(d).type.name;
    if (name === "bulletList" || name === "orderedList" || name === "listItem") return true;
  }
  return false;
}

function headingLevel(id: SlashItemId): 1 | 2 | 3 | null {
  if (id === "heading1") return 1;
  if (id === "heading2") return 2;
  if (id === "heading3") return 3;
  return null;
}

// Checked BEFORE the slash is inserted, at the collapsed cursor.
// - Headings use PM's raw setBlockType, NOT Tiptap's setHeading: setNode falls
//   back to clearNodes() when the block can't be re-typed, so in a list item's
//   leading paragraph setHeading would lift the item out of the list and split
//   it rather than refuse.
// - Inside any list neither list item is offered: toggleBulletList in a
//   bulleted list UNWRAPS it, and in a numbered list it re-types the whole
//   enclosing list — neither is "insert a block".
function allowedItems(editor: Editor): SlashItem[] {
  const state = editor.state;
  const pos = state.selection.from;
  const inList = insideList(state, pos);
  const headingType = state.schema.nodes.heading;
  return SLASH_ITEMS.filter((item) => {
    const level = headingLevel(item.id);
    if (level !== null) return headingType !== undefined && setBlockType(headingType, { level })(state);
    switch (item.id) {
      case "bulletList":
        return !inList && editor.can().toggleBulletList();
      case "orderedList":
        return !inList && editor.can().toggleOrderedList();
      case "blockquote":
        return editor.can().setBlockquote();
      case "codeBlock":
        return canTurnIntoCodeBlock(state, state.selection.$from);
      default:
        return false;
    }
  });
}

/** Longest query the menu keeps open on; every label and alias is shorter. */
const MAX_QUERY_LENGTH = 32;

// #1589 B: a query may hold single spaces BETWEEN words ("/heading 2"), so a
// label is typeable as written. It may not start with whitespace ("/ " is prose),
// hold a doubled space, a tab/newline or a leaf, or run past MAX_QUERY_LENGTH.
// The menu still closes the moment no item matches, so ordinary prose after a
// "/" is never captured. A non-breaking space (what a browser may insert for a
// typed trailing space) counts as a space.
function slashQueryShapeOk(query: string): boolean {
  if (query.length > MAX_QUERY_LENGTH || query.includes(LEAF)) return false;
  const spaced = query.replace(/\u00a0/g, " ");
  if (/[^\S ]/.test(spaced)) return false;
  return !spaced.startsWith(" ") && !spaced.includes("  ");
}

function slashOpensAt(doc: PMNode, pos: number): boolean {
  const $pos = doc.resolve(pos);
  if ($pos.parent.type.name !== "paragraph") return false;
  if ($pos.parentOffset === 0) return true;
  const before = $pos.parent.textBetween($pos.parentOffset - 1, $pos.parentOffset, undefined, LEAF);
  return /\s/.test(before);
}

type Chain = ReturnType<Editor["chain"]>;

/**
 * Run a menu item: delete the "/query" text and insert the block, as ONE
 * transaction that also closes the menu. Returns false (and changes nothing)
 * if the item can't apply.
 */
export function runSlashItem(editor: Editor, id: SlashItemId): boolean {
  const state = slashMenuKey.getState(editor.state);
  if (state === undefined || !state.active || !editor.view.editable) return false;
  if (!state.matches.some((item) => item.id === id)) return false;
  const range = { from: state.from, to: editor.state.selection.head };
  const apply = (chain: Chain): Chain => {
    const cleared = chain.deleteRange(range);
    const level = headingLevel(id);
    if (level !== null) {
      return cleared.command(({ state: chainState, dispatch }) => {
        const heading = chainState.schema.nodes.heading;
        return heading !== undefined && setBlockType(heading, { level })(chainState, dispatch);
      });
    }
    if (id === "bulletList") return cleared.toggleBulletList();
    if (id === "orderedList") return cleared.toggleOrderedList();
    if (id === "codeBlock") return cleared.command(({ state: chainState, dispatch }) => turnIntoCodeBlock(chainState, dispatch));
    return cleared.setBlockquote();
  };
  // Tiptap's chain().run() dispatches even when a command in it fails, which
  // would delete "/query" and insert nothing — so dry-run the whole chain first.
  if (!apply(editor.can().chain()).run()) return false;
  return apply(
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.setMeta(slashMenuKey, { close: true } satisfies SlashMeta);
        return true;
      })
  ).run();
}

function closeMenu(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(slashMenuKey, { close: true } satisfies SlashMeta));
}

export const SlashMenuExtension = Extension.create<PmSlashMenuOptions>({
  name: "slashMenu",
  // Above StarterKit's (and Tiptap core's) Enter/arrow keymaps, so an open
  // menu's keys never reach them.
  priority: 1000,
  addOptions() {
    return { onChange: undefined, isEnabled: undefined };
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const options = this.options;
    // #1460 U4: Edit only, read live — the editor changes mode without a remount.
    const usable = (view: EditorView): boolean => view.editable && options.isEnabled?.() !== false;
    return [
      new Plugin<SlashPluginState>({
        key: slashMenuKey,
        state: {
          init: () => INACTIVE,
          apply(tr, prev, _oldState, newState): SlashPluginState {
            const meta = tr.getMeta(slashMenuKey) as SlashMeta | undefined;
            if (meta !== undefined && "close" in meta) return INACTIVE;
            let from: number;
            let allowed: readonly SlashItem[];
            let index: number;
            if (meta !== undefined && "open" in meta) {
              from = meta.open.pos;
              allowed = meta.open.allowed;
              index = 0;
            } else if (prev.active) {
              from = tr.mapping.map(prev.from);
              allowed = prev.allowed;
              index = meta !== undefined && "index" in meta ? meta.index : prev.index;
            } else {
              return INACTIVE;
            }
            const { selection, doc } = newState;
            if (!selection.empty) return INACTIVE;
            const head = selection.head;
            if (from < 0 || head < from + 1 || from + 1 > doc.content.size) return INACTIVE;
            const $slash = doc.resolve(from);
            const $head = doc.resolve(head);
            // The caret left the textblock the "/" is in.
            if ($slash.parent !== $head.parent || $slash.start() !== $head.start()) return INACTIVE;
            if (doc.textBetween(from, from + 1, undefined, LEAF) !== "/") return INACTIVE;
            const query = doc.textBetween(from + 1, head, undefined, LEAF);
            if (!slashQueryShapeOk(query)) return INACTIVE;
            const matches = filterSlashItems(allowed, query);
            if (matches.length === 0) return INACTIVE;
            const clamped = Math.min(Math.max(index, 0), matches.length - 1);
            if (
              prev.active &&
              prev.from === from &&
              prev.query === query &&
              prev.index === clamped &&
              prev.allowed === allowed &&
              prev.matches.length === matches.length &&
              prev.matches.every((m, i) => m === matches[i])
            ) {
              return prev;
            }
            return { active: true, from, query, index: clamped, allowed, matches };
          },
        },
        props: {
          handleTextInput(view, from, to, text) {
            if (text !== "/" || from !== to || !usable(view)) return false;
            if (!view.state.selection.empty) return false;
            if (!slashOpensAt(view.state.doc, from)) return false;
            const allowed = allowedItems(editor);
            if (allowed.length === 0) return false;
            const tr = view.state.tr.insertText("/", from, to);
            tr.setMeta(slashMenuKey, { open: { pos: from, allowed } } satisfies SlashMeta);
            view.dispatch(tr);
            return true;
          },
          handleKeyDown(view, event) {
            const state = slashMenuKey.getState(view.state);
            if (state === undefined || !state.active || !usable(view)) return false;
            if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return false;
            const count = state.matches.length;
            switch (event.key) {
              case "ArrowDown":
              case "ArrowUp": {
                const next = (state.index + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
                view.dispatch(view.state.tr.setMeta(slashMenuKey, { index: next } satisfies SlashMeta));
                break;
              }
              case "Enter":
              case "Tab": {
                if (event.shiftKey) return false;
                const item = state.matches[state.index];
                if (item === undefined || !runSlashItem(editor, item.id)) closeMenu(view);
                break;
              }
              case "Escape":
                closeMenu(view);
                break;
              default:
                return false;
            }
            // document-view.tsx has bubble-phase window keydown listeners
            // (Escape clears the selected marker; the comment shortcut) — an
            // open menu's keys are the menu's alone.
            event.preventDefault();
            event.stopPropagation();
            return true;
          },
          handleDOMEvents: {
            // Leaving the editor dismisses the menu (the menu's own options
            // preventDefault on mousedown, so clicking one never blurs).
            blur(view) {
              if (slashMenuKey.getState(view.state)?.active === true) closeMenu(view);
              return false;
            },
          },
        },
        view() {
          let reported: SlashMenuSnapshot | null = null;
          let closeQueued = false;
          const report = (next: SlashMenuSnapshot | null): void => {
            if (next === reported) return;
            reported = next;
            options.onChange?.(next);
          };
          return {
            update(updated, prevState) {
              const state = slashMenuKey.getState(updated.state);
              if (!usable(updated) && state?.active === true) {
                // Went read-only (or left Edit) with the menu open: hide it now, and close
                // the plugin state outside this update cycle.
                report(null);
                if (!closeQueued) {
                  closeQueued = true;
                  queueMicrotask(() => {
                    closeQueued = false;
                    if (updated.isDestroyed) return;
                    if (slashMenuKey.getState(updated.state)?.active === true) closeMenu(updated);
                  });
                }
                return;
              }
              if (state === slashMenuKey.getState(prevState) && (state?.active !== true || reported !== null)) return;
              report(snapshotOf(state));
            },
            destroy() {
              report(null);
            },
          };
        },
      }),
    ];
  },
});
