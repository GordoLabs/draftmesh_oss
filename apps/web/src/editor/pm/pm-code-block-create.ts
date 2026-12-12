// #1485: making a code block in Edit. Three doors, one rule:
//  - the fenced-code input rule: ``` or ~~~ (an info string optional) alone
//    in a paragraph, then Enter;
//  - the "/" Insert block menu's Code block item (pm-slash-menu.ts);
//  - the toolbar's Code block button (prose-toolbar.tsx).
//
// Each turns ONE top-level paragraph into a `codeBlock` (pm-schema.ts
// CodeBlockNode) and refuses (changes nothing) anywhere else:
//  - inside a list item or a quote: a code block there is read-only or an
//    island once reloaded (#1457 / #1471), so it is not offered;
//  - a paragraph holding anything code cannot (a comment's marker chip, an
//    image, a hard break, formatting): `setBlockType` would clear it
//    (`clearIncompatible`), deleting a comment or formatting.
//
// The new block carries the fence the user typed (or the canonical ```), so
// pm-code-block.ts `serializeCodeBlock` writes it fresh and re-reads it before
// it is trusted; no other block's bytes are touched.
import { Extension, InputRule, type Editor } from "@tiptap/core";
import type { NodeType, ResolvedPos } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";

import { DEFAULT_CODE_BLOCK_ATTRS, holdsWhatCodeCannot, type CodeBlockAttrs } from "./pm-code-block";

/** ``` or ~~~ (or longer), an info string with no whitespace (and no backtick, which a backtick fence cannot hold), then Enter. */
export const CODE_FENCE_INPUT_RE = /^(`{3,}|~{3,})([^\s`]*)\n$/;

function codeBlockType(state: EditorState): NodeType | null {
  return state.schema.nodes["codeBlock"] ?? null;
}

/**
 * True when the textblock at `$pos` is a top-level paragraph that can become
 * a code block without losing anything: no marker chip, image, hard break or
 * formatting mark in it.
 */
export function canTurnIntoCodeBlock(state: EditorState, $pos: ResolvedPos): boolean {
  const code = codeBlockType(state);
  if (code === null || $pos.depth !== 1) return false;
  const paragraph = $pos.parent;
  if (paragraph.type.name !== "paragraph") return false;
  if (holdsWhatCodeCannot(paragraph, 0, code)) return false;
  const index = $pos.index(0);
  return state.doc.canReplaceWith(index, index + 1, code);
}

/** The attributes of a code block opened with `fence` and `info` (a canonical ``` when omitted). */
export function newCodeBlockAttrs(fence = "```", info = ""): CodeBlockAttrs {
  return { ...DEFAULT_CODE_BLOCK_ATTRS, mdFence: fence, mdInfo: info, mdClose: fence };
}

/**
 * Turn the top-level paragraph holding the selection into a code block (its
 * text becomes the code, line for line). False, with nothing changed, when
 * the selection spans more than one textblock or `canTurnIntoCodeBlock`
 * refuses.
 */
export function turnIntoCodeBlock(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const { $from, $to } = state.selection;
  const code = codeBlockType(state);
  if (code === null || $from.parent !== $to.parent || !$from.sameParent($to)) return false;
  if (!canTurnIntoCodeBlock(state, $from)) return false;
  if (dispatch !== undefined) {
    const pos = $from.before(1);
    dispatch(state.tr.setBlockType(pos, pos + $from.parent.nodeSize, code, newCodeBlockAttrs()).scrollIntoView());
  }
  return true;
}

export interface CodeBlockInputRuleOptions {
  /** Whether the rule may fire right now (Edit mode); omitted = always. Read on every keystroke. */
  isEnabled?: () => boolean;
}

/**
 * The fenced-code input rule. Its own extension, not part of CodeBlockNode,
 * so it can be gated on the live mode: in Suggest the capture backstop would
 * refuse the conversion's ReplaceAroundStep, and a rule that still claimed
 * the key would swallow the Enter.
 */
export const CodeBlockInputRuleExtension = Extension.create<CodeBlockInputRuleOptions>({
  name: "codeBlockInputRule",
  // Above the core keymap's Enter (splitBlock): Tiptap's input-rule plugin
  // sees Enter in its own handleKeyDown, which must run first.
  priority: 900,
  addOptions() {
    return { isEnabled: undefined };
  },
  addInputRules() {
    const options = this.options;
    const editor: Editor = this.editor;
    return [
      new InputRule({
        find: CODE_FENCE_INPUT_RE,
        // Not Backspace-undoable: Tiptap's `undoInputRule` would invert the
        // retype (code block back to paragraph), which `codeBlockJoinGuard`
        // refuses, yet the command still claims the key, so Backspace did
        // nothing for as long as the rule stayed armed. Backspace now deletes
        // the empty block like any other; Mod-Z still undoes the rule.
        undoable: false,
        handler: ({ state, range, match }) => {
          if (options.isEnabled?.() === false || !editor.view.editable) return null;
          const code = codeBlockType(state);
          if (code === null) return null;
          const $start = state.doc.resolve(range.from);
          const typed = match[0].slice(0, -1);
          // The paragraph holds the fence and nothing else, caret at its end.
          if ($start.parentOffset !== 0 || $start.parent.textContent !== typed) return null;
          if (range.to !== $start.end() || !canTurnIntoCodeBlock(state, $start)) return null;
          state.tr
            .delete(range.from, range.to)
            .setBlockType(range.from, range.from, code, newCodeBlockAttrs(match[1]!, match[2] ?? ""));
          return undefined;
        },
      }),
    ];
  },
});
