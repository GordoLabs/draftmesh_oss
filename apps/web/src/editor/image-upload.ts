// Issue #473 (spec D8): paste / drop an image FILE → upload it next to the
// document → insert what the upload returned at the caret or drop point.
//
// #1462 U6.4: ONE upload loop for both surfaces. `runImageUploads` owns the
// order of operations — placeholder, upload, failure report, wait out a
// marker-op lock, insert at the placeholder's mapped position — and each
// surface supplies an `UploadTarget` that knows how to place, find and
// remove its placeholder and how to insert the result:
//   - the Code view (CodeMirror, markdown only): `codeImageUpload` in
//     code-image-upload.ts, inserting the markdown as text;
//   - Edit (ProseMirror): `pm/pm-image-upload.ts`, inserting an image node.
//
// The placeholder is the surface's own decoration, mapped through every
// change, so the result lands where it was pasted even if the user keeps
// typing meanwhile. A failed upload removes the placeholder, inserts nothing,
// and reports its message through `onError`.
//
// This module is the neutral half: it imports no editor library, so the
// ProseMirror surface can use it without pulling CodeMirror into its module
// graph (the import guard in anchor-hints.test.ts checks it). The CodeMirror
// adapter is code-image-upload.ts.
import {
  notInsertedMessage,
  waitUntil,
  type ImageUploader,
  type ImageUploadFile,
  type ImageUploadResult,
} from "../workspaces/asset-upload";

/** One surface's placeholder + insert operations, as the shared loop sees them. */
export interface UploadTarget {
  /** Show a placeholder at `at`; returns its id. */
  add(at: number): number;
  /** Remove placeholder `id` (a no-op if it is already gone). */
  remove(id: number): void;
  /** Placeholder `id`'s current (mapped) position, or null when it was lost. */
  pos(id: number): number | null;
  /** The surface is torn down: nothing may be dispatched into it any more. */
  gone(): boolean;
  /** The surface is locked (a marker operation is about to adopt content). */
  locked(): boolean;
  /**
   * Insert the upload at `at`, removing placeholder `id` in the same change.
   * Returns the position after the insert (where the next file goes), or null
   * when it could not be inserted (the target has removed the placeholder).
   */
  insert(at: number, id: number, result: Extract<ImageUploadResult, { ok: true }>): number | null;
  /** Clamp a position into the surface's document. */
  clamp(at: number): number;
}

const UPLOAD_FAILED = "Couldn’t upload the image: something went wrong.";
const INSERT_FAILED = "Couldn’t insert the image here.";

/**
 * Upload `files` in order and insert each one at `at` (mapped through any
 * edits made meanwhile), each next file after the previous one. Never throws.
 * Resolves once every file has been handled.
 */
export async function runImageUploads(
  target: UploadTarget,
  files: readonly ImageUploadFile[],
  at: number,
  uploader: ImageUploader,
  onError?: (message: string) => void
): Promise<void> {
  let next = target.clamp(at);
  for (const file of files) {
    // A torn-down surface (the user left Code, or the editor unmounted) still
    // gets every remaining file uploaded and reported with its saved path:
    // the user pasted N images and hears about N. Only the placeholder and the
    // insert are skipped — nothing is dispatched into a destroyed view.
    // #1481: when the surface went because the reader opened another
    // document, DocumentView's `onError` drops these reports instead of
    // showing them over that document (its relative links would be wrong).
    const id = target.gone() ? null : target.add(next);
    let result: ImageUploadResult;
    try {
      result = await uploader(file);
    } catch {
      result = { ok: false, message: UPLOAD_FAILED };
    }
    if (!result.ok) {
      if (id !== null && !target.gone()) target.remove(id);
      onError?.(result.message);
      continue;
    }
    if (id === null || target.gone()) {
      onError?.(notInsertedMessage(result));
      continue;
    }
    // A marker operation locks the surface and then adopts the host's content
    // wholesale — anything inserted meanwhile would be wiped. Wait the lock
    // out; the placeholder maps through whatever the adopt changes.
    const insertable = await waitUntil(
      () => !target.locked(),
      () => target.gone() || target.pos(id) === null
    );
    const mapped = insertable ? target.pos(id) : null;
    if (mapped === null) {
      // Surface gone, placeholder lost (a re-projection or a switch away and
      // back), or still locked: never guess an offset — the file exists, so
      // say where it went rather than dropping it silently.
      if (!target.gone()) target.remove(id);
      onError?.(notInsertedMessage(result));
      continue;
    }
    const after = target.insert(mapped, id, result);
    if (after === null) {
      onError?.(INSERT_FAILED);
      continue;
    }
    next = after;
  }
}
