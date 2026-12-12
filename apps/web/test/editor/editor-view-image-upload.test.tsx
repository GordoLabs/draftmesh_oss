// @vitest-environment jsdom

import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EditorSurface } from "../../src/editor/editor-view";
import type { ImageUploader } from "../../src/workspaces/asset-upload";

afterEach(cleanup);

function transfer(files: File[]): DataTransfer {
  const fileList = Object.assign([...files], { item: (index: number) => files[index] ?? null });
  return {
    files: fileList as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    types: ["Files"],
    getData: () => "",
  } as unknown as DataTransfer;
}

function fireImage(view: EditorView, type: "paste" | "drop", file: File): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", {
    value: transfer([file]),
  });
  view.contentDOM.dispatchEvent(event);
  return event;
}

describe("#496: Code image authority refreshes without remounting", () => {
  it("enables and revokes paste/drop live without claiming denied events or changing the selection", async () => {
    const file = new File([new Uint8Array([0x89, 0x50])], "shot.png", { type: "image/png" });
    const uploader = vi.fn<ImageUploader>(async () => ({
      ok: true,
      assetPath: "images/shot.png",
      markdown: "![shot](images/shot.png)",
      src: "images/shot.png",
      alt: "shot",
    }));
    const common = {
      initialDoc: "abcdef",
      onDocChange: () => {},
      format: "markdown" as const,
    };
    const mounted = render(<EditorSurface {...common} />);
    const host = await waitFor(() => {
      const element = mounted.getByTestId("cm-host") as HTMLDivElement & { __cmView?: EditorView };
      expect(element.__cmView).toBeDefined();
      return element;
    });
    const view = host.__cmView!;

    view.dispatch({ selection: EditorSelection.range(1, 4) });
    fireImage(view, "paste", file);
    expect(uploader).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("abcdef");
    expect(view.state.selection.main).toMatchObject({ from: 1, to: 4 });

    mounted.rerender(<EditorSurface {...common} imageUpload={uploader} />);
    expect(host.__cmView).toBe(view);
    view.posAtCoords = (() => 6) as EditorView["posAtCoords"];
    const allowed = fireImage(view, "drop", file);
    expect(allowed.defaultPrevented).toBe(true);
    await waitFor(() => expect(view.state.doc.toString()).toBe("abcdef![shot](images/shot.png)"));
    expect(uploader).toHaveBeenCalledTimes(1);

    mounted.rerender(<EditorSurface {...common} />);
    expect(host.__cmView).toBe(view);
    view.dispatch({ selection: EditorSelection.range(1, 4) });
    const before = view.state.doc.toString();
    fireImage(view, "paste", file);
    fireImage(view, "drop", file);
    expect(uploader).toHaveBeenCalledTimes(1);
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.selection.main).toMatchObject({ from: 1, to: 4 });
  });
});

describe("#1461 U5.5: EditorSurface lets go of its view", () => {
  it("onDestroy hands back the view onReady gave, when the surface unmounts", () => {
    const onReady = vi.fn<(view: EditorView) => void>();
    const onDestroy = vi.fn<(view: EditorView) => void>();
    const mounted = render(<EditorSurface initialDoc="abc" onDocChange={() => {}} onReady={onReady} onDestroy={onDestroy} />);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onDestroy).not.toHaveBeenCalled();
    mounted.unmount();
    expect(onDestroy).toHaveBeenCalledTimes(1);
    expect(onDestroy.mock.calls[0]![0]).toBe(onReady.mock.calls[0]![0]);
  });
});
