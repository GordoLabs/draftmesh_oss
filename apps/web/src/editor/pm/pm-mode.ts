// #1460 U4 (spec D5): View, Suggest and Edit are modes of ONE mounted
// ProseMirror view. A mode switch never rebuilds the editor: every extension
// is installed once, and the ones that belong to a single mode read the live
// mode through a getter and stand aside outside it.
//
// `pmModeKey` is the meta pm-editor.tsx dispatches (a doc-unchanged,
// selection-preserving transaction) whenever the mode changes, so plugins
// whose decorations or plugin-view reports depend on the mode recompute in
// place: the reference titles (pm-dm-references.ts), the task-item boxes'
// `disabled`, the table row menu's report, an open slash menu closing.
import type { EditorState } from "@tiptap/pm/state";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";

export type PmMode = "view" | "suggest" | "edit";

/** The meta key of a mode-change transaction; its value is the new {@link PmMode}. */
export const pmModeKey = new PluginKey("pmMode");

/** The mode a transaction switched to, or null when it is not a mode change. */
export function pmModeChange(tr: Transaction): PmMode | null {
  const value = tr.getMeta(pmModeKey) as PmMode | undefined;
  return value ?? null;
}

type AnyFn = (...args: never[]) => unknown;

/**
 * A copy of `plugin` whose props, `appendTransaction` and `filterTransaction`
 * stand aside while `isActive()` is false: a handler answers "not handled"
 * (`undefined`/`false`), a `transform*` prop hands its input back unchanged,
 * `appendTransaction` appends nothing and `filterTransaction` lets every
 * transaction through. Plugin state, the key and the plugin view are kept as
 * they are, so a `PluginKey.getState` lookup elsewhere still resolves, and a
 * plugin view that must also stand aside checks the mode itself.
 *
 * Used for the plugins that belong to one mode only (suggest capture's
 * backstop, stamp and gestures; prosemirror-tables' `tableEditing` and the
 * Edit table guard), which used to be left out of the extension list at
 * construction time and so needed a remount to change.
 */
export function gatePlugin<T>(plugin: Plugin<T>, isActive: () => boolean): Plugin<T> {
  const spec = plugin.spec;
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(spec.props ?? {})) {
    if (name === "handleDOMEvents" && value !== null && typeof value === "object") {
      const handlers: Record<string, unknown> = {};
      for (const [event, handler] of Object.entries(value as Record<string, unknown>)) {
        if (typeof handler !== "function") {
          handlers[event] = handler;
          continue;
        }
        const fn = handler as AnyFn;
        handlers[event] = function (this: unknown, ...args: never[]) {
          return isActive() ? fn.apply(this, args) : false;
        };
      }
      props[name] = handlers;
      continue;
    }
    if (typeof value !== "function") {
      props[name] = value;
      continue;
    }
    const fn = value as AnyFn;
    const passThrough = name.startsWith("transform");
    props[name] = function (this: unknown, ...args: never[]) {
      if (isActive()) return fn.apply(this, args);
      return passThrough ? (args as unknown[])[0] : undefined;
    };
  }
  const append = spec.appendTransaction;
  const filter = spec.filterTransaction;
  return new Plugin<T>({
    ...spec,
    props: props as typeof spec.props,
    ...(append === undefined
      ? {}
      : {
          appendTransaction(this: Plugin<T>, trs: readonly Transaction[], oldState: EditorState, newState: EditorState) {
            return isActive() ? append.call(this, trs, oldState, newState) : null;
          },
        }),
    ...(filter === undefined
      ? {}
      : {
          filterTransaction(this: Plugin<T>, tr: Transaction, state: EditorState) {
            return isActive() ? filter.call(this, tr, state) : true;
          },
        }),
  });
}
