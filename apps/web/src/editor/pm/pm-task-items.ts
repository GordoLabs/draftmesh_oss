// #1457 (one-model editor U3.2, unit B): GFM task items on the live PM surface.
//
// A task item is an ordinary `listItem` whose `checked` attribute is a
// boolean (pm-schema.ts; md-to-pm.ts reads it, with the exact `[ ]` / `[x]` /
// `[X]` bytes in `mdCheckbox`). StarterKit's ListItem cannot be swapped
// (`@tiptap/extension-list` is not a direct dependency of apps/web), so this
// extension adds, on top of it:
//
//  - A node view for every listItem. A plain item renders exactly as the
//    schema renders it (`li`, which is also the content DOM). A task item
//    renders `li.dm-task-item[data-checked]` holding a non-editable box with a
//    real `<input type=checkbox>` and a separate content div. Clicking the box
//    sets `checked` and `mdCheckbox` together in one transaction, so a save
//    rewrites only the `[ ]` / `[x]` bytes (pm-splice.ts's checkbox path, or
//    the whole-block serializer, which writes the same bytes for a list it
//    reproduces). The box is disabled when the view is not editable or under
//    suggest capture, and both are re-checked when it is clicked.
//  - Enter in a task item splits it into a new UNCHECKED task item. The
//    split keeps the item's `mdLead`/`mdGap` (keepOnSplit) and drops
//    `mdOrdinal` and the task attributes (Tiptap 3.32's `getSplittedAttributes`
//    keeps only keepOnSplit attributes); the override then stamps the new box.
//    On an empty last paragraph the key is left to ListItem, so an empty task
//    item lifts/exits exactly as an empty plain item does.
//  - Tab / Shift-Tab run ListItem's own sink / lift and then reset the moved
//    items' `mdLead` to "": a lead is relative to the container the item came
//    from, and a lifted item keeping a 2-3 space lead after a `- x` sibling
//    would nest under it (pm-block-serialize.ts also backstops that).
//
// Edit only: under `capture: "suggest"` every key returns false, so suggest
// capture's own Enter / Tab handling (and its block-structure telemetry) runs
// exactly as before. There is no toolbar indent/outdent (prose-toolbar.tsx has
// only the list toggles), so the keys are the one sink/lift path.
import { Extension } from "@tiptap/core";
import { DOMSerializer, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { EditorView, NodeView, ViewMutationRecord } from "@tiptap/pm/view";

/** What a split stamps on the new item of a task item: an unchecked box. */
export const NEW_TASK_ITEM_ATTRS: Readonly<Record<string, unknown>> = {
  checked: false,
  mdCheckbox: "[ ]",
  mdCheckboxGap: " ",
};

const CHECKBOX_CLASS = "dm-task-checkbox";

function isTaskItem(node: PMNode): boolean {
  return node.type.name === "listItem" && typeof node.attrs["checked"] === "boolean";
}

/** The attributes a click writes: `checked` and its canonical box together. */
export function toggledTaskAttrs(item: PMNode, checked: boolean): Record<string, unknown> {
  return { ...item.attrs, checked, mdCheckbox: checked ? "[x]" : "[ ]" };
}

class ListItemView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private readonly input: HTMLInputElement | null = null;
  private readonly box: HTMLElement | null = null;

  constructor(
    private node: PMNode,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
    private readonly locked: (view: EditorView) => boolean
  ) {
    const toDOM = node.type.spec.toDOM;
    const rendered: { dom: globalThis.Node; contentDOM?: HTMLElement } = toDOM
      ? DOMSerializer.renderSpec(document, toDOM(node))
      : { dom: document.createElement("li") };
    this.dom = rendered.dom as HTMLElement;
    if (!isTaskItem(node)) {
      this.contentDOM = (rendered.contentDOM as HTMLElement | undefined) ?? this.dom;
      return;
    }
    this.dom.classList.add("dm-task-item");
    const box = document.createElement("span");
    box.className = "dm-task-box";
    box.contentEditable = "false";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = CHECKBOX_CLASS;
    input.setAttribute("aria-label", "Done");
    input.checked = node.attrs["checked"] === true;
    input.disabled = locked(view);
    // Keep the caret and focus where they are; the click itself still lands.
    input.addEventListener("mousedown", (event) => event.preventDefault());
    input.addEventListener("change", () => this.onChange());
    box.appendChild(input);
    const content = document.createElement("div");
    content.className = "dm-task-content";
    this.dom.appendChild(box);
    this.dom.appendChild(content);
    this.contentDOM = content;
    this.input = input;
    this.box = box;
  }

  private onChange(): void {
    const input = this.input;
    if (input === null) return;
    const wanted = input.checked;
    const pos = this.getPos();
    const item = pos === undefined ? null : this.view.state.doc.nodeAt(pos);
    if (this.locked(this.view) || pos === undefined || item === null || !isTaskItem(item)) {
      input.checked = this.node.attrs["checked"] === true;
      input.disabled = this.locked(this.view);
      return;
    }
    if (item.attrs["checked"] !== wanted) {
      this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, toggledTaskAttrs(item, wanted)));
    }
    // A filtered transaction leaves the node as it was: show what the doc holds.
    input.checked = this.node.attrs["checked"] === true;
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type || isTaskItem(node) !== isTaskItem(this.node)) return false;
    this.node = node;
    if (this.input !== null) {
      const checked = node.attrs["checked"] === true;
      this.input.checked = checked;
      this.dom.setAttribute("data-checked", String(checked));
    }
    return true;
  }

  stopEvent(event: Event): boolean {
    return this.box !== null && event.target instanceof Node && this.box.contains(event.target);
  }

  ignoreMutation(mutation: ViewMutationRecord): boolean {
    if (this.box === null) return false;
    if (mutation.type === "selection") return false;
    return !this.contentDOM.contains(mutation.target);
  }
}

/** The listItem node view, and the boxes' `disabled` kept in step with `setEditable`. */
function captureOf(options: {
  capture?: "suggest";
  getCapture?: () => "suggest" | undefined;
}): () => "suggest" | undefined {
  const { capture, getCapture } = options;
  return getCapture ?? (() => capture);
}

function taskItemPlugin(capture: () => "suggest" | undefined): Plugin {
  const locked = (view: EditorView): boolean => capture() === "suggest" || !view.editable;
  return new Plugin({
    key: new PluginKey("dmTaskItems"),
    props: {
      nodeViews: {
        listItem: (node, view, getPos) => new ListItemView(node, view, getPos, locked),
      },
    },
    view(view) {
      let last = locked(view);
      return {
        update(current) {
          const now = locked(current);
          if (now === last) return;
          last = now;
          current.dom.querySelectorAll<HTMLInputElement>(`input.${CHECKBOX_CLASS}`).forEach((input) => {
            input.disabled = now;
          });
        },
      };
    },
  });
}

/** Set `mdLead` to "" on the listItems the selection spans, at the depth of the one holding its start. */
function resetMovedLeads(tr: Transaction): void {
  const { $from, $to } = tr.selection;
  let depth = -1;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === "listItem") {
      depth = d;
      break;
    }
  }
  if (depth < 1) return;
  const list = $from.node(depth - 1);
  const listStart = $from.start(depth - 1);
  const first = $from.index(depth - 1);
  const last = $to.depth >= depth && $to.start(depth - 1) === listStart ? $to.index(depth - 1) : first;
  let pos = listStart;
  list.forEach((child, offset, index) => {
    if (index < first || index > last) return;
    pos = listStart + offset;
    if (child.type.name === "listItem" && child.attrs["mdLead"] !== "") tr.setNodeAttribute(pos, "mdLead", "");
  });
}

/**
 * Task items and list-item moves on the live Edit surface (see the file
 * comment). Priority above StarterKit's ListItem (100), whose Enter / Tab /
 * Shift-Tab it runs first, and below the table and slash-menu keys (1000).
 */
export const TaskItemsExtension = Extension.create<{
  capture?: "suggest";
  /** #1460 U4: the live capture (the editor changes mode without a remount); takes precedence over `capture`. */
  getCapture?: () => "suggest" | undefined;
}>({
  name: "dmTaskItems",
  priority: 200,

  addOptions() {
    return { capture: undefined, getCapture: undefined };
  },

  addKeyboardShortcuts() {
    const capture = captureOf(this.options);
    const editing = (): boolean => capture() !== "suggest" && this.editor.isEditable;
    const move = (lift: boolean) => (): boolean => {
      if (!editing()) return false;
      // A chain dispatches whatever its commands built even when one fails,
      // so ask first: a Tab that cannot sink must not touch a lead.
      const can = this.editor.can();
      if (!(lift ? can.liftListItem("listItem") : can.sinkListItem("listItem"))) return false;
      const chain = this.editor.chain();
      return (lift ? chain.liftListItem("listItem") : chain.sinkListItem("listItem"))
        .command(({ tr }) => {
          resetMovedLeads(tr);
          return true;
        })
        .run();
    };
    return {
      Enter: () => {
        if (!editing()) return false;
        const { $from, empty } = this.editor.state.selection;
        if ($from.depth < 2) return false;
        const item = $from.node(-1);
        if (!isTaskItem(item)) return false;
        // An empty last paragraph: ListItem's own Enter (lift / exit), as for any empty item.
        if (empty && $from.parent.content.size === 0 && item.childCount === $from.indexAfter(-1)) return false;
        return this.editor.commands.splitListItem("listItem", NEW_TASK_ITEM_ATTRS);
      },
      Tab: move(false),
      "Shift-Tab": move(true),
    };
  },

  addProseMirrorPlugins() {
    return [taskItemPlugin(captureOf(this.options))];
  },
});
