// @vitest-environment jsdom
//
// Issue #473 (spec D8): pasting / dropping an image FILE on the Editing (PM)
// surface uploads it and inserts an `image` node whose `rawText` is the
// returned markdown — so the serialized buffer carries `![alt](images/x.png)`
// byte-for-byte and re-parses as an image. Non-image pastes, failures and
// Suggesting are pinned as unchanged.
//
// jsdom setup follows pm-image-nodeview.test.tsx / prose-toolbar-toggle.test.tsx.
import { act, cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { pmExtensions } from "../../src/editor/pm/pm-schema";
import type { ImageUploader, ImageUploadResult } from "../../src/workspaces/asset-upload";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const OK: ImageUploadResult = {
  ok: true,
  assetPath: "notes/images/shot.png",
  markdown: "![shot](images/shot.png)",
  src: "images/shot.png",
  alt: "shot",
};

/** A DataTransfer-shaped object jsdom can carry on a plain Event. */
function transfer(files: File[], text = ""): DataTransfer {
  const fileList = Object.assign([...files], { item: (i: number) => files[i] ?? null });
  return {
    files: fileList as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    types: text === "" ? ["Files"] : ["text/plain"],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  } as unknown as DataTransfer;
}

function fireTransfer(target: Element, type: "paste" | "drop", data: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", { value: data });
  target.dispatchEvent(event);
  return event;
}

const pngFile = (): File => new File([new Uint8Array([0x89, 0x50])], "shot.png", { type: "image/png" });

async function mount(opts: {
  source: string;
  imageUpload?: ImageUploader | null;
  onImageUploadError?: (m: string) => void;
  mode?: "suggest";
  onEdited?: () => void;
}): Promise<{ ref: React.RefObject<PmEditorHandle | null> }> {
  const ref = createRef<PmEditorHandle>();
  await act(async () => {
    render(
      <PmEditor
        ref={ref}
        source={opts.source}
        imageUpload={opts.imageUpload}
        onImageUploadError={opts.onImageUploadError}
        mode={opts.mode}
        onEdited={opts.onEdited}
      />
    );
  });
  return { ref };
}

/** Caret right after the first occurrence of `needle`. */
function caretAfter(ref: React.RefObject<PmEditorHandle | null>, needle: string): void {
  const editor = ref.current!.editor!;
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at !== -1) return false;
    if (node.isText) {
      const idx = (node.text ?? "").indexOf(needle);
      if (idx !== -1) at = pos + idx + needle.length;
    }
    return true;
  });
  if (at === -1) throw new Error(`needle ${needle} not found`);
  act(() => {
    editor.commands.setTextSelection(at);
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("PM image paste/drop upload", () => {
  it("paste of an image file uploads it and inserts an image node that serializes to the markdown", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(
      () => new Promise<ImageUploadResult>((r) => (resolveUpload = r))
    );
    const onEdited = vi.fn();
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader, onEdited });
    caretAfter(ref, "Hello");

    const dom = ref.current!.editor!.view.dom;
    const event = fireTransfer(dom, "paste", transfer([pngFile()]));
    expect(event.defaultPrevented).toBe(true);
    expect(uploader).toHaveBeenCalledTimes(1);
    expect(uploader.mock.calls[0]?.[0]).toBeInstanceOf(File);

    // While in flight: a placeholder widget, no doc change.
    expect(dom.querySelector("[data-dm-image-uploading]")).not.toBeNull();
    expect(ref.current!.serialize()).toBe("Hello world\n");
    expect(onEdited).not.toHaveBeenCalled();

    await act(async () => {
      resolveUpload(OK);
    });
    await settle();

    const md = ref.current!.serialize();
    expect(md).toBe("Hello![shot](images/shot.png) world\n");
    // The landed image is a user edit: what makes the caller save it.
    expect(onEdited).toHaveBeenCalled();
    expect(dom.querySelector("[data-dm-image-uploading]")).toBeNull();

    // Round trip: the serialized buffer re-parses to an image node with the same bytes.
    const schema = getSchema(pmExtensions());
    const reparsed = parseMarkdownToPm(md!, schema);
    const images: string[] = [];
    reparsed.doc.descendants((node) => {
      if (node.type.name === "image") images.push(String(node.attrs["rawText"]));
      return true;
    });
    expect(images).toEqual(["![shot](images/shot.png)"]);
  });

  it("the image lands where it was pasted even if text is typed before it meanwhile", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise<ImageUploadResult>((r) => (resolveUpload = r)));
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader });
    caretAfter(ref, "Hello");
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile()]));
    act(() => {
      ref.current!.editor!.commands.insertContentAt(1, "Oh ");
    });
    await act(async () => {
      resolveUpload(OK);
    });
    await settle();
    expect(ref.current!.serialize()).toBe("Oh Hello![shot](images/shot.png) world\n");
  });

  it("drop of an image file inserts at the drop point", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const { ref } = await mount({ source: "Alpha beta\n", imageUpload: uploader });
    const view = ref.current!.editor!.view;
    // jsdom has no layout: aim the drop right after "Alpha".
    view.posAtCoords = () => ({ pos: 6, inside: -1 });
    const event = fireTransfer(view.dom, "drop", transfer([pngFile()]));
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(ref.current!.serialize()).toBe("Alpha![shot](images/shot.png) beta\n");
  });

  it("a failed upload inserts nothing and reports the message", async () => {
    const uploader = vi.fn<ImageUploader>(async () => ({ ok: false, message: "Couldn’t upload “shot.png”: too big." }));
    const errors: string[] = [];
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader, onImageUploadError: (m) => errors.push(m) });
    caretAfter(ref, "Hello");
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile()]));
    await settle();
    expect(errors).toEqual(["Couldn’t upload “shot.png”: too big."]);
    expect(ref.current!.serialize()).toBe("Hello world\n");
    expect(ref.current!.editor!.view.dom.querySelector("[data-dm-image-uploading]")).toBeNull();
  });

  it("a text paste never reaches the uploader", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader });
    caretAfter(ref, "Hello");
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([], " there"));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
    expect(ref.current!.serialize()).toBe("Hello there world\n");
  });

  it("a non-image file paste is left alone", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader });
    caretAfter(ref, "Hello");
    const pdf = new File(["%PDF"], "a.pdf", { type: "application/pdf" });
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pdf]));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
  });

  it("read-only Editing does not upload", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const ref = createRef<PmEditorHandle>();
    await act(async () => {
      render(<PmEditor ref={ref} source="Hello world\n" imageUpload={uploader} readOnly />);
    });
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile()]));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
  });

  it("Suggesting never uploads, even when handed an uploader", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader, mode: "suggest" });
    caretAfter(ref, "Hello");
    const view = ref.current!.editor!.view;
    fireTransfer(view.dom, "paste", transfer([pngFile()]));
    view.posAtCoords = () => ({ pos: 3, inside: -1 });
    fireTransfer(view.dom, "drop", transfer([pngFile()]));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
    expect(ref.current!.serialize()).toBe("Hello world\n");
  });

  it("no uploader: an image paste behaves as before (not claimed)", async () => {
    const { ref } = await mount({ source: "Hello world\n" });
    caretAfter(ref, "Hello");
    const event = fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile()]));
    await settle();
    expect(ref.current!.serialize()).toBe("Hello world\n");
    expect(ref.current!.editor!.view.dom.querySelector("[data-dm-image-uploading]")).toBeNull();
    // Not claimed by our handler (PM's own clipboard path decides the default).
    expect(event.defaultPrevented).toBe(false);
  });
});

// #473 verify round: the regressions confirmed on the PM surface.
describe("PM image upload — verify-round regressions", () => {
  it("a paste that also carries text is left to the normal paste — nothing is uploaded", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const { ref } = await mount({ source: "Hello\n", imageUpload: uploader });
    caretAfter(ref, "Hello");
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile()], "A1\tB1"));
    expect(uploader).not.toHaveBeenCalled();
  });

  it("an upload finishing while the editor is locked waits for the lock, then inserts", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise<ImageUploadResult>((r) => (resolveUpload = r)));
    const { ref } = await mount({ source: "Hello world\n", imageUpload: uploader });
    caretAfter(ref, "Hello");
    const editor = ref.current!.editor!;
    fireTransfer(editor.view.dom, "paste", transfer([pngFile()]));
    act(() => editor.setEditable(false));
    await act(async () => {
      resolveUpload(OK);
      await new Promise((r) => setTimeout(r, 250));
    });
    expect(ref.current!.serialize()).toBe("Hello world\n");
    await act(async () => {
      editor.setEditable(true);
      await new Promise((r) => setTimeout(r, 250));
    });
    expect(ref.current!.serialize()).toBe("Hello![shot](images/shot.png) world\n");
  });

  it("reports the saved path when the editor is torn down mid-upload", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise<ImageUploadResult>((r) => (resolveUpload = r)));
    const onError = vi.fn();
    const { ref } = await mount({ source: "Hello\n", imageUpload: uploader, onImageUploadError: onError });
    caretAfter(ref, "Hello");
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile()]));
    const view = ref.current!.editor!.view;
    cleanup();
    // Tiptap's React binding destroys the view on a later tick.
    await new Promise((r) => setTimeout(r, 50));
    expect(view.isDestroyed).toBe(true);
    await act(async () => {
      resolveUpload(OK);
    });
    await settle();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining(`Saved the image as ${OK.ok ? OK.assetPath : ""}`));
  });

  // #1462 U6 verify: the shared loop used to `return` once the view was gone,
  // so the second of two pasted images was never uploaded and never reported.
  it("two images, editor torn down during the first upload: both are uploaded and reported", async () => {
    const resolvers: Array<(r: ImageUploadResult) => void> = [];
    const uploader = vi.fn<ImageUploader>(() => new Promise<ImageUploadResult>((r) => resolvers.push(r)));
    const onError = vi.fn();
    const { ref } = await mount({ source: "Hello\n", imageUpload: uploader, onImageUploadError: onError });
    caretAfter(ref, "Hello");
    const b: ImageUploadResult = { ...OK, assetPath: "notes/images/b.png", markdown: "![b](images/b.png)", src: "images/b.png", alt: "b" };
    const pngB = new File([new Uint8Array([0x89, 0x50])], "b.png", { type: "image/png" });
    fireTransfer(ref.current!.editor!.view.dom, "paste", transfer([pngFile(), pngB]));
    expect(uploader).toHaveBeenCalledTimes(1);
    const view = ref.current!.editor!.view;
    cleanup();
    await new Promise((r) => setTimeout(r, 50));
    expect(view.isDestroyed).toBe(true);
    await act(async () => {
      resolvers[0]!(OK);
    });
    await settle();
    await settle();
    expect(uploader).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers[1]!(b);
    });
    await settle();
    await settle();
    expect(onError.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining("Saved the image as notes/images/shot.png"),
      expect.stringContaining("Saved the image as notes/images/b.png"),
    ]);
  });
});
