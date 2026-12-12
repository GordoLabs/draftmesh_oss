// Issue #473 (spec D8) / #1462 U6.4: the Code view's (CodeMirror) image
// paste/drop adapter. The upload loop itself is the neutral `runImageUploads`
// in image-upload.ts, shared with the ProseMirror surface; this file supplies
// the CodeMirror `UploadTarget` and the DOM handlers. Kept apart from the loop
// so ProseMirror never imports CodeMirror.
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";

import { imageFilesFromPaste, imageFilesFromTransfer, type ImageUploader } from "../workspaces/asset-upload";
import { runImageUploads, type UploadTarget } from "./image-upload";

// The Code view target. Only ever part of the markdown CODE
// surface config (editor-state.ts's `surfaceExtensions`), and every event
// re-checks `state.readOnly`. #1461 U5.5: CodeMirror is not mounted at all in
// Read, Suggest and Edit. The CM buffer is the model in Code, so the markdown
// goes in as an ordinary change — never a parallel string.

export interface CodeImageUploadConfig {
  uploader?: ImageUploader;
  /** Read at the start of every DOM event so a caller can grant or revoke
   * upload authority without rebuilding the EditorView. When supplied, this
   * is authoritative even when it returns null/undefined. */
  getUploader?: () => ImageUploader | null | undefined;
  onError?: (message: string) => void;
}

function currentUploader(config: CodeImageUploadConfig): ImageUploader | null {
  if (config.getUploader !== undefined) return config.getUploader() ?? null;
  return config.uploader ?? null;
}

const addPlaceholder = StateEffect.define<{ id: number; pos: number }>({
  map: (value, mapping) => ({ id: value.id, pos: mapping.mapPos(value.pos) }),
});
const removePlaceholder = StateEffect.define<number>();

class UploadingWidget extends WidgetType {
  constructor(readonly id: number) {
    super();
  }
  eq(other: UploadingWidget): boolean {
    return other.id === this.id;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "dm-image-upload-placeholder text-xs text-zinc-500 italic";
    span.setAttribute("data-dm-image-uploading", "");
    span.setAttribute("aria-hidden", "true");
    span.textContent = "Uploading image…";
    return span;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const placeholderField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    let next = set.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addPlaceholder)) {
        next = next.update({
          add: [Decoration.widget({ widget: new UploadingWidget(effect.value.id), side: -1 }).range(effect.value.pos)],
        });
      } else if (effect.is(removePlaceholder)) {
        const id = effect.value;
        next = next.update({
          filter: (_from, _to, deco) => !(deco.spec.widget instanceof UploadingWidget && deco.spec.widget.id === id),
        });
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function placeholderPos(view: EditorView, id: number): number | null {
  let found: number | null = null;
  view.state.field(placeholderField, false)?.between(0, view.state.doc.length, (from, _to, deco) => {
    if (deco.spec.widget instanceof UploadingWidget && deco.spec.widget.id === id) {
      found = from;
      return false;
    }
    return undefined;
  });
  return found;
}

let nextId = 1;

/**
 * Views whose Code surface is not mounted any more — torn down (#1461 U5.5:
 * leaving Code unmounts the view). The constructor clears the mark (#473
 * verify: a per-view latch that never cleared silently dropped every later
 * upload in that mount).
 */
const surfaceGone = new WeakSet<EditorView>();
const surfaceTracker = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      surfaceGone.delete(view);
    }
    destroy(): void {
      surfaceGone.add(this.view);
    }
  }
);

function codeTarget(view: EditorView): UploadTarget {
  const clamp = (at: number): number => Math.max(0, Math.min(at, view.state.doc.length));
  return {
    add(at) {
      const id = nextId++;
      view.dispatch({ effects: addPlaceholder.of({ id, pos: at }) });
      return id;
    },
    remove(id) {
      view.dispatch({ effects: removePlaceholder.of(id) });
    },
    pos: (id) => placeholderPos(view, id),
    gone: () => surfaceGone.has(view),
    locked: () => view.state.readOnly,
    insert(at, id, result) {
      const insertAt = clamp(at);
      const end = insertAt + result.markdown.length;
      view.dispatch({
        changes: { from: insertAt, insert: result.markdown },
        selection: { anchor: end },
        effects: removePlaceholder.of(id),
        userEvent: "input.paste",
      });
      return end;
    },
    clamp,
  };
}

/** The Code-surface paste/drop handler + its placeholder field. */
export function codeImageUpload(config: CodeImageUploadConfig): Extension {
  return [
    placeholderField,
    surfaceTracker,
    EditorView.domEventHandlers({
      paste(event, view) {
        if (view.state.readOnly) return false;
        const files = imageFilesFromPaste(event.clipboardData);
        if (files.length === 0) return false;
        const uploader = currentUploader(config);
        // Authority can change while this EditorView remains mounted. Consume
        // a denied image event so CodeMirror's generic paste fallback cannot
        // delete a selection, but do so before preventDefault or any dispatch.
        if (uploader === null) return true;
        event.preventDefault();
        const { from, to } = view.state.selection.main;
        // A paste replaces the selected range, like any other paste.
        if (from !== to) view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: "delete" });
        void runImageUploads(codeTarget(view), files, from, uploader, config.onError);
        return true;
      },
      drop(event, view) {
        if (view.state.readOnly) return false;
        const files = imageFilesFromTransfer(event.dataTransfer);
        if (files.length === 0) return false;
        const uploader = currentUploader(config);
        // Revocation must leave the drop and document untouched; consuming it
        // here prevents CodeMirror's generic fallback from interpreting it.
        if (uploader === null) return true;
        event.preventDefault();
        let pos: number | null = null;
        try {
          pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        } catch {
          pos = null;
        }
        void runImageUploads(codeTarget(view), files, pos ?? view.state.selection.main.head, uploader, config.onError);
        return true;
      },
    }),
  ];
}
