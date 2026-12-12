// @vitest-environment jsdom
//
// Issue #473 (spec D8): the prose toolbar's "Insert image" button — opens a
// hidden file picker restricted to the writable types, uploads the picked
// file, and inserts it at the caret through the same path as paste/drop.
//
// Harness mirrors prose-toolbar-toggle.test.tsx (PmEditor onReady → state →
// ProseToolbar's `editor` prop, like document-view.tsx's readyPmEditor).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import type { JSX, RefObject } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { ProseToolbar } from "../../src/editor/pm/prose-toolbar";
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
  assetPath: "images/chart.png",
  markdown: "![chart](images/chart.png)",
  src: "images/chart.png",
  alt: "chart",
};

function Harness(props: {
  pmRef: RefObject<PmEditorHandle | null>;
  imageUpload?: ImageUploader | null;
  onImageUploadError?: (m: string) => void;
  disabled?: boolean;
}): JSX.Element {
  const [editor, setEditor] = useState<Editor | null>(null);
  return (
    <>
      <ProseToolbar
        editor={editor}
        disabled={props.disabled}
        imageUpload={props.imageUpload}
        onImageUploadError={props.onImageUploadError}
      />
      <PmEditor ref={props.pmRef} source={"Hello world\n"} readOnly={props.disabled} onReady={setEditor} />
    </>
  );
}

async function mount(props: Omit<Parameters<typeof Harness>[0], "pmRef">): Promise<RefObject<PmEditorHandle | null>> {
  const pmRef = createRef<PmEditorHandle>();
  await act(async () => {
    render(<Harness pmRef={pmRef} {...props} />);
  });
  return pmRef;
}

function pickFiles(input: HTMLInputElement, files: File[]): void {
  Object.defineProperty(input, "files", { value: files, configurable: true });
  fireEvent.change(input);
}

function fileInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>("input[data-dm-image-upload-input]");
  if (input === null) throw new Error("no image file input");
  return input;
}

describe("ProseToolbar Insert image", () => {
  it("opens a picker limited to png/jpeg/gif/webp and inserts the uploaded image at the caret", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const pmRef = await mount({ imageUpload: uploader });
    act(() => {
      pmRef.current!.editor!.commands.setTextSelection(6); // after "Hello"
    });

    const input = fileInput();
    expect(input.type).toBe("file");
    expect(input.accept).toBe("image/png,image/jpeg,image/gif,image/webp");
    expect(input.hidden).toBe(true);
    const clickSpy = vi.spyOn(input, "click").mockImplementation(() => {});

    const button = screen.getByRole("button", { name: "Insert image" });
    expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    const file = new File([new Uint8Array([1, 2, 3])], "Chart.png", { type: "image/png" });
    await act(async () => {
      pickFiles(input, [file]);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(uploader).toHaveBeenCalledWith(file);
    expect(pmRef.current!.serialize()).toBe("Hello![chart](images/chart.png) world\n");
  });

  it("reports a failed upload and inserts nothing", async () => {
    const uploader = vi.fn<ImageUploader>(async () => ({ ok: false, message: "nope" }));
    const errors: string[] = [];
    const pmRef = await mount({ imageUpload: uploader, onImageUploadError: (m) => errors.push(m) });
    act(() => {
      pmRef.current!.editor!.commands.setTextSelection(1);
    });
    await act(async () => {
      pickFiles(fileInput(), [new File(["x"], "a.png", { type: "image/png" })]);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(errors).toEqual(["nope"]);
    expect(pmRef.current!.serialize()).toBe("Hello world\n");
  });

  it("is disabled when the toolbar is disabled, and does nothing", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    await mount({ imageUpload: uploader, disabled: true });
    const button = screen.getByRole("button", { name: "Insert image" });
    expect(button).toHaveProperty("disabled", true);
    const input = fileInput();
    const clickSpy = vi.spyOn(input, "click").mockImplementation(() => {});
    fireEvent.click(button);
    expect(clickSpy).not.toHaveBeenCalled();
    await act(async () => {
      pickFiles(input, [new File(["x"], "a.png", { type: "image/png" })]);
    });
    expect(uploader).not.toHaveBeenCalled();
  });

  it("is disabled while no uploader is available, and absent when none is wired", async () => {
    const pmRef = await mount({ imageUpload: null });
    act(() => {
      pmRef.current!.editor!.commands.setTextSelection(1);
    });
    // The other block controls are live — only the image button is off.
    expect(screen.getByRole("button", { name: "Bullet list" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Insert image" })).toHaveProperty("disabled", true);
    cleanup();
    await mount({});
    expect(screen.queryByRole("button", { name: "Insert image" })).toBeNull();
  });
});
