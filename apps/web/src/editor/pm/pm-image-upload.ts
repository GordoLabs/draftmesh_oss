// Issue #473 (spec D8): paste / drop / pick an image FILE on the Editing
// surface → upload it next to the document → insert an `image` node whose
// `rawText` is exactly the markdown the upload returned.
//
// Why a node rather than text: pm-block-serialize.ts emits an image node's
// `rawText` verbatim, so inserting `{ rawText: "![a](images/a.png)", src, alt }`
// serializes to precisely those bytes — the same contract md-to-pm.ts builds
// for an image it parsed. Inserting the markdown as TEXT would instead be
// escaped by the serializer (`!\[a\]…`) and never become an image.
//
// While the upload runs, a WIDGET decoration marks the insertion point
// ("Uploading image…"). A decoration is PM's own rendering (never a stamped
// attribute on a node PM owns), and it maps through every transaction, so
// the image lands where it was pasted/dropped even if the user keeps typing.
// A failed upload removes the placeholder and inserts nothing; the message
// goes to `onError`. The upload loop itself is shared with the Code view
// (`runImageUploads`, ../image-upload.ts; #1462 U6.4).
//
// Only mounted on the Editing surface (pm-editor.tsx gates on `capture`):
// Suggesting keeps pm-suggest-capture.ts's drop block untouched.
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import {
  imageFilesFromPaste,
  imageFilesFromTransfer,
  type ImageUploader,
  type ImageUploadFile,
} from "../../workspaces/asset-upload";
import { runImageUploads, type UploadTarget } from "../image-upload";

export interface PmImageUploadOptions {
  /** The CURRENT uploader, or null when this surface can't upload (read through a ref by the caller). */
  getUploader: () => ImageUploader | null;
  /** Report a failed upload's user-facing message. */
  onError?: (message: string) => void;
}

type PlaceholderMeta = { add: { id: number; pos: number } } | { remove: { id: number } };

const uploadPlaceholderKey = new PluginKey<DecorationSet>("dmImageUploadPlaceholder");

let nextPlaceholderId = 1;

function placeholderWidget(): HTMLElement {
  const span = document.createElement("span");
  span.className = "dm-image-upload-placeholder text-xs text-zinc-500 italic";
  span.setAttribute("data-dm-image-uploading", "");
  span.setAttribute("aria-hidden", "true");
  span.textContent = "Uploading image…";
  return span;
}

function placeholderPos(state: EditorState, id: number): number | null {
  const set = uploadPlaceholderKey.getState(state);
  if (!set) return null;
  const found = set.find(undefined, undefined, (spec) => (spec as { id?: number }).id === id);
  return found[0]?.from ?? null;
}

function clampPos(doc: PMNode, pos: number): number {
  return Math.max(0, Math.min(pos, doc.content.size));
}

function pmTarget(view: EditorView): UploadTarget {
  const remove = (id: number): void => {
    const meta: PlaceholderMeta = { remove: { id } };
    view.dispatch(view.state.tr.setMeta(uploadPlaceholderKey, meta).setMeta("addToHistory", false));
  };
  return {
    add(at) {
      const id = nextPlaceholderId++;
      const meta: PlaceholderMeta = { add: { id, pos: at } };
      view.dispatch(view.state.tr.setMeta(uploadPlaceholderKey, meta).setMeta("addToHistory", false));
      return id;
    },
    remove,
    pos: (id) => placeholderPos(view.state, id),
    gone: () => view.isDestroyed,
    locked: () => !view.editable,
    insert(at, id, result) {
      const removeMeta: PlaceholderMeta = { remove: { id } };
      const tr = view.state.tr.setMeta(uploadPlaceholderKey, removeMeta);
      const insertAt = clampPos(tr.doc, at);
      const imageType = view.state.schema.nodes["image"];
      if (imageType === undefined) {
        view.dispatch(tr.setMeta("addToHistory", false));
        return null;
      }
      const node = imageType.create({ rawText: result.markdown, src: result.src, alt: result.alt, title: null });
      try {
        tr.insert(insertAt, node);
        const after = tr.mapping.map(insertAt);
        tr.setSelection(TextSelection.near(tr.doc.resolve(clampPos(tr.doc, after))));
        view.dispatch(tr);
        return clampPos(view.state.doc, after);
      } catch {
        remove(id);
        return null;
      }
    },
    clamp: (at) => clampPos(view.state.doc, at),
  };
}

/**
 * Upload `files` one by one and insert each as an image node at `pos`
 * (mapped through whatever happens meanwhile). Never throws. Resolves once
 * every file has been handled. #1462 U6.4: the loop is the shared
 * `runImageUploads` (../image-upload.ts); this file supplies the PM target.
 */
export async function uploadImagesIntoPm(
  view: EditorView,
  files: readonly ImageUploadFile[],
  pos: number,
  uploader: ImageUploader,
  onError?: (message: string) => void
): Promise<void> {
  await runImageUploads(pmTarget(view), files, pos, uploader, onError);
}

function dropPos(view: EditorView, event: DragEvent): number {
  try {
    const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
    if (hit) return hit.pos;
  } catch {
    // jsdom / no layout — fall through to the selection.
  }
  return view.state.selection.from;
}

export const ImageUploadExtension = Extension.create<PmImageUploadOptions>({
  name: "dmImageUpload",

  addOptions() {
    return { getUploader: () => null, onError: undefined };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin<DecorationSet>({
        key: uploadPlaceholderKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            let next = set.map(tr.mapping, tr.doc);
            const meta = tr.getMeta(uploadPlaceholderKey) as PlaceholderMeta | undefined;
            if (meta && "add" in meta) {
              const widget = Decoration.widget(meta.add.pos, placeholderWidget, {
                id: meta.add.id,
                side: -1,
              });
              next = next.add(tr.doc, [widget]);
            } else if (meta && "remove" in meta) {
              const id = meta.remove.id;
              next = next.remove(next.find(undefined, undefined, (spec) => (spec as { id?: number }).id === id));
            }
            return next;
          },
        },
        props: {
          decorations(state) {
            return uploadPlaceholderKey.getState(state);
          },
          handlePaste(view, event) {
            const uploader = options.getUploader();
            if (uploader === null || !view.editable) return false;
            const files = imageFilesFromPaste(event.clipboardData);
            if (files.length === 0) return false;
            event.preventDefault();
            // A paste replaces a selected text range, like any other paste.
            const { selection } = view.state;
            if (!selection.empty && selection instanceof TextSelection) {
              view.dispatch(view.state.tr.deleteSelection());
            }
            void uploadImagesIntoPm(view, files, view.state.selection.from, uploader, options.onError);
            return true;
          },
          handleDrop(view, event, _slice, moved) {
            if (moved) return false;
            const uploader = options.getUploader();
            if (uploader === null || !view.editable) return false;
            const files = imageFilesFromTransfer(event.dataTransfer);
            if (files.length === 0) return false;
            event.preventDefault();
            void uploadImagesIntoPm(view, files, dropPos(view, event), uploader, options.onError);
            return true;
          },
        },
      }),
    ];
  },
});
