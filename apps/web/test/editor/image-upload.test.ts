// @vitest-environment jsdom
//
// Issue #473 (spec D8): paste / drop an image FILE into the CM6 Code surface
// uploads it and inserts the markdown through `view.dispatch` (the buffer is
// the one source of truth). Only the markdown Code surface carries the
// handler, and a read-only buffer refuses it. #1461 U5.5: CodeMirror is not
// mounted behind the PM surface at all any more, so there is no hidden buffer.
// #1462 U6.4: the Code adapter lives in code-image-upload.ts and the shared
// `runImageUploads` loop in image-upload.ts; the loop's own cases run against
// a fake target below.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { createEditorState, setEditorLocked } from "../../src/editor/editor-state";
import { runImageUploads, type UploadTarget } from "../../src/editor/image-upload";
import type { ImageUploader, ImageUploadResult } from "../../src/workspaces/asset-upload";

const OK: ImageUploadResult = {
  ok: true,
  assetPath: "images/shot.png",
  markdown: "![shot](images/shot.png)",
  src: "images/shot.png",
  alt: "shot",
};

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.innerHTML = "";
});

function transfer(files: File[], text = ""): DataTransfer {
  const fileList = Object.assign([...files], { item: (i: number) => files[i] ?? null });
  return {
    files: fileList as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    types: text === "" ? ["Files"] : ["text/plain"],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  } as unknown as DataTransfer;
}

function fire(view: EditorView, type: "paste" | "drop", data: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", { value: data });
  view.contentDOM.dispatchEvent(event);
  return event;
}

const pngFile = (): File => new File([new Uint8Array([0x89, 0x50])], "shot.png", { type: "image/png" });

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

function mount(opts: {
  doc: string;
  uploader: ImageUploader;
  onError?: (m: string) => void;
  readOnly?: boolean;
  format?: "markdown" | "json";
  caret?: number;
  onDocChange?: (d: string) => void;
}): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState(opts.doc, opts.onDocChange ?? (() => {}), {
      readOnly: opts.readOnly ?? false,
      format: opts.format ?? "markdown",
      imageUpload: { uploader: opts.uploader, onError: opts.onError },
    }),
    parent,
  });
  views.push(view);
  if (opts.caret !== undefined) view.dispatch({ selection: EditorSelection.cursor(opts.caret) });
  return view;
}

describe("CM Code surface image paste/drop", () => {
  it("paste uploads and inserts the markdown at the caret via dispatch", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise<ImageUploadResult>((r) => (resolveUpload = r)));
    const changes: string[] = [];
    const view = mount({ doc: "Hello world", uploader, caret: 5, onDocChange: (d) => changes.push(d) });

    const event = fire(view, "paste", transfer([pngFile()]));
    expect(event.defaultPrevented).toBe(true);
    expect(uploader).toHaveBeenCalledTimes(1);
    expect(view.dom.querySelector("[data-dm-image-uploading]")).not.toBeNull();
    expect(view.state.doc.toString()).toBe("Hello world");

    // An edit before the insertion point while the upload runs.
    view.dispatch({ changes: { from: 0, insert: "Oh " } });
    resolveUpload(OK);
    await settle();

    expect(view.state.doc.toString()).toBe("Oh Hello![shot](images/shot.png) world");
    expect(changes.at(-1)).toBe("Oh Hello![shot](images/shot.png) world");
    expect(view.state.selection.main.head).toBe("Oh Hello![shot](images/shot.png)".length);
    expect(view.dom.querySelector("[data-dm-image-uploading]")).toBeNull();
  });

  it("paste over a selection replaces it", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const view = mount({ doc: "Hello world", uploader });
    view.dispatch({ selection: EditorSelection.range(5, 11) });
    fire(view, "paste", transfer([pngFile()]));
    await settle();
    expect(view.state.doc.toString()).toBe("Hello![shot](images/shot.png)");
  });

  it("drop inserts at the drop point", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const view = mount({ doc: "Alpha beta", uploader, caret: 0 });
    view.posAtCoords = (() => 5) as EditorView["posAtCoords"];
    const event = fire(view, "drop", transfer([pngFile()]));
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(view.state.doc.toString()).toBe("Alpha![shot](images/shot.png) beta");
  });

  it("a failed upload inserts nothing and reports the message", async () => {
    const uploader = vi.fn<ImageUploader>(async () => ({ ok: false, message: "Couldn’t upload: too big." }));
    const errors: string[] = [];
    const view = mount({ doc: "Hello world", uploader, caret: 5, onError: (m) => errors.push(m) });
    fire(view, "paste", transfer([pngFile()]));
    await settle();
    expect(errors).toEqual(["Couldn’t upload: too big."]);
    expect(view.state.doc.toString()).toBe("Hello world");
    expect(view.dom.querySelector("[data-dm-image-uploading]")).toBeNull();
  });

  it("a text paste is not claimed", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const view = mount({ doc: "Hello world", uploader, caret: 5 });
    const event = fire(view, "paste", transfer([], " there"));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("Hello there world");
    expect(event.defaultPrevented).toBe(true); // CM's own paste handled it
  });

  it("read-only Code (a lock, or no edit right) never uploads", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const view = mount({ doc: "Hello world", uploader, caret: 5, readOnly: true });
    fire(view, "paste", transfer([pngFile()]));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
    // Unlocking in place turns it on.
    setEditorLocked(view, false);
    fire(view, "paste", transfer([pngFile()]));
    await settle();
    expect(uploader).toHaveBeenCalledTimes(1);
  });

  it("a JSON document's Code view never uploads", async () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const view = mount({ doc: "{}", uploader, format: "json", caret: 1 });
    fire(view, "paste", transfer([pngFile()]));
    await settle();
    expect(uploader).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("{}");
  });
});

// #473 verify round: three regressions the adversarial lenses confirmed.
describe("CM Code surface image upload — verify-round regressions", () => {
  it("reports the saved path instead of dropping the link when the Code view goes away mid-upload", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise((r) => (resolveUpload = r)));
    const onError = vi.fn();
    const view = mount({ doc: "hello", uploader, onError, caret: 5 });
    fire(view, "paste", transfer([pngFile()]));
    // #1461 U5.5: leaving Code unmounts the view (there is no hidden surface).
    views.splice(views.indexOf(view), 1);
    view.destroy();
    resolveUpload(OK);
    await settle();
    await settle();
    expect(view.state.doc.toString()).toBe("hello");
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Saved the image as images/shot.png"));
  });

  it("a paste that also carries text is a text paste — nothing is uploaded", () => {
    const uploader = vi.fn<ImageUploader>(async () => OK);
    const view = mount({ doc: "", uploader });
    fire(view, "paste", transfer([pngFile()], "A1\tB1"));
    expect(uploader).not.toHaveBeenCalled();
    // CodeMirror's own paste handling took it: the text landed, not a link.
    expect(view.state.doc.toString()).toBe("A1\tB1");
  });

  it("an upload finishing while a marker op locks the buffer waits, then inserts", async () => {
    let resolveUpload: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise((r) => (resolveUpload = r)));
    const view = mount({ doc: "hello", uploader, caret: 5 });
    fire(view, "paste", transfer([pngFile()]));
    setEditorLocked(view, true);
    resolveUpload(OK);
    await new Promise((r) => setTimeout(r, 250));
    expect(view.state.doc.toString()).toBe("hello");
    setEditorLocked(view, false);
    await new Promise((r) => setTimeout(r, 250));
    expect(view.state.doc.toString()).toBe("hello![shot](images/shot.png)");
  });
});

// #1462 U6.4: the one upload loop both surfaces share, against a fake target.
describe("runImageUploads (shared loop)", () => {
  type Log = string[];
  function fakeTarget(log: Log, opts: { locked?: () => boolean; gone?: () => boolean; lose?: Set<number>; failInsert?: boolean } = {}) {
    const placeholders = new Map<number, number>();
    let id = 0;
    const target: UploadTarget = {
      add(at) {
        id += 1;
        placeholders.set(id, at);
        log.push(`add ${id}@${at}`);
        return id;
      },
      remove(i) {
        placeholders.delete(i);
        log.push(`remove ${i}`);
      },
      pos: (i) => (opts.lose?.has(i) ? null : (placeholders.get(i) ?? null)),
      gone: () => opts.gone?.() ?? false,
      locked: () => opts.locked?.() ?? false,
      insert(at, i, result) {
        placeholders.delete(i);
        if (opts.failInsert) {
          log.push(`insert-failed ${i}`);
          return null;
        }
        log.push(`insert ${i}@${at} ${result.markdown}`);
        return at + result.markdown.length;
      },
      clamp: (at) => Math.max(0, Math.min(at, 100)),
    };
    return target;
  }
  const ok = (name: string): ImageUploadResult => ({
    ok: true,
    assetPath: `images/${name}.png`,
    markdown: `![${name}](images/${name}.png)`,
    src: `images/${name}.png`,
    alt: name,
  });
  const file = (name: string): File => new File([new Uint8Array([1])], `${name}.png`, { type: "image/png" });

  it("uploads in order, each next file after the previous insert", async () => {
    const log: Log = [];
    const uploader = vi.fn<ImageUploader>(async (f) => ok((f as File).name.replace(".png", "")));
    await runImageUploads(fakeTarget(log), [file("a"), file("b")], 500, uploader);
    const a = "![a](images/a.png)";
    expect(log).toEqual([
      "add 1@100", // clamped
      `insert 1@100 ${a}`,
      `add 2@${100 + a.length}`,
      `insert 2@${100 + a.length} ![b](images/b.png)`,
    ]);
    expect(uploader.mock.calls.map(([f]) => (f as File).name)).toEqual(["a.png", "b.png"]);
  });

  it("a failed or throwing upload removes the placeholder, reports, and goes on", async () => {
    const log: Log = [];
    const errors: string[] = [];
    const uploader = vi
      .fn<ImageUploader>()
      .mockResolvedValueOnce({ ok: false, message: "too big" })
      .mockRejectedValueOnce(new Error("net"))
      .mockResolvedValueOnce(ok("c"));
    await runImageUploads(fakeTarget(log), [file("a"), file("b"), file("c")], 0, uploader, (m) => errors.push(m));
    expect(errors).toEqual(["too big", "Couldn’t upload the image: something went wrong."]);
    expect(log).toEqual(["add 1@0", "remove 1", "add 2@0", "remove 2", "add 3@0", "insert 3@0 ![c](images/c.png)"]);
  });

  it("waits out a lock, then inserts", async () => {
    const log: Log = [];
    let locked = true;
    const done = runImageUploads(fakeTarget(log, { locked: () => locked }), [file("a")], 3, async () => ok("a"));
    await new Promise((r) => setTimeout(r, 250));
    expect(log).toEqual(["add 1@3"]);
    locked = false;
    await done;
    expect(log).toEqual(["add 1@3", "insert 1@3 ![a](images/a.png)"]);
  });

  it("a surface gone mid-upload inserts nothing, and every remaining file is still uploaded and reported", async () => {
    const log: Log = [];
    const errors: string[] = [];
    let gone = false;
    const uploader = vi.fn<ImageUploader>(async (f) => {
      gone = true;
      return ok((f as File).name.replace(".png", ""));
    });
    await runImageUploads(fakeTarget(log, { gone: () => gone }), [file("a"), file("b")], 0, uploader, (m) => errors.push(m));
    // No remove or add into a torn-down surface.
    expect(log).toEqual(["add 1@0"]);
    expect(uploader).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([
      expect.stringContaining("Saved the image as images/a.png"),
      expect.stringContaining("Saved the image as images/b.png"),
    ]);
  });

  it("a surface already gone still reports a failed upload's own message", async () => {
    const log: Log = [];
    const errors: string[] = [];
    await runImageUploads(fakeTarget(log, { gone: () => true }), [file("a")], 0, async () => ({ ok: false, message: "too big" }), (m) =>
      errors.push(m)
    );
    expect(log).toEqual([]);
    expect(errors).toEqual(["too big"]);
  });

  it("a lost placeholder is never guessed at: removed and reported", async () => {
    const log: Log = [];
    const errors: string[] = [];
    await runImageUploads(fakeTarget(log, { lose: new Set([1]) }), [file("a")], 0, async () => ok("a"), (m) => errors.push(m));
    expect(log).toEqual(["add 1@0", "remove 1"]);
    expect(errors).toEqual([expect.stringContaining("Saved the image as images/a.png")]);
  });

  it("an insert the target refuses is reported", async () => {
    const log: Log = [];
    const errors: string[] = [];
    await runImageUploads(fakeTarget(log, { failInsert: true }), [file("a")], 0, async () => ok("a"), (m) => errors.push(m));
    expect(log).toEqual(["add 1@0", "insert-failed 1"]);
    expect(errors).toEqual(["Couldn’t insert the image here."]);
  });
});

// #1462 U6 verify: the Code view on the shared loop. Before U6 the Code loop
// uploaded every remaining file after the view went away and reported each
// saved path; the shared loop's early `return` on a gone target dropped the
// rest silently. No file is dropped silently on either surface.
describe("Code view upload: torn down mid-paste", () => {
  const ok = (name: string): ImageUploadResult => ({
    ok: true,
    assetPath: `images/${name}.png`,
    markdown: `![${name}](images/${name}.png)`,
    src: `images/${name}.png`,
    alt: name,
  });
  const png = (name: string): File => new File([new Uint8Array([0x89, 0x50])], `${name}.png`, { type: "image/png" });
  const drain = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) await settle();
  };

  it("control: two files, view stays mounted, both inserted in order", async () => {
    const uploader = vi.fn<ImageUploader>(async (f) => ok((f.name ?? "").replace(/\.png$/, "")));
    const errors: string[] = [];
    const view = mount({ doc: "x", uploader, onError: (m) => errors.push(m), caret: 1 });
    fire(view, "paste", transfer([png("a"), png("b")]));
    await drain();
    expect(view.state.doc.toString()).toBe("x![a](images/a.png)![b](images/b.png)");
    expect(errors).toEqual([]);
  });

  it("control: one file, view destroyed mid-upload, the saved path is reported", async () => {
    let resolve: (r: ImageUploadResult) => void = () => {};
    const uploader = vi.fn<ImageUploader>(() => new Promise((r) => (resolve = r)));
    const errors: string[] = [];
    const view = mount({ doc: "x", uploader, onError: (m) => errors.push(m), caret: 1 });
    fire(view, "paste", transfer([png("a")]));
    views.splice(views.indexOf(view), 1);
    view.destroy();
    resolve(ok("a"));
    await drain();
    expect(errors).toEqual([expect.stringContaining("Saved the image as images/a.png")]);
  });

  it("two files, view destroyed during the first upload: the second is still uploaded and reported", async () => {
    const resolvers: Array<(r: ImageUploadResult) => void> = [];
    const uploader = vi.fn<ImageUploader>(() => new Promise((r) => resolvers.push(r)));
    const errors: string[] = [];
    const view = mount({ doc: "x", uploader, onError: (m) => errors.push(m), caret: 1 });
    fire(view, "paste", transfer([png("a"), png("b")]));
    expect(uploader).toHaveBeenCalledTimes(1);
    views.splice(views.indexOf(view), 1);
    view.destroy();
    resolvers[0]!(ok("a"));
    await drain();
    expect(uploader).toHaveBeenCalledTimes(2);
    resolvers[1]!(ok("b"));
    await drain();
    expect(view.state.doc.toString()).toBe("x");
    expect(errors).toEqual([
      expect.stringContaining("Saved the image as images/a.png"),
      expect.stringContaining("Saved the image as images/b.png"),
    ]);
  });
});
