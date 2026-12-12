// @vitest-environment jsdom
//
// #1460 U4: Read on the ProseMirror surface.
//  - the root carries `data-dm-reading` while the reading gate is on (the hook
//    styles.css scopes Read's look to), and drops it when the gate goes off;
//  - an island's document-relative image (block-render.ts's srcless
//    `img[data-dm-asset-src]`) is hydrated through the document's asset cache,
//    in every mode, from the island options or else the live `image`
//    extension's own getter; its lease is released when the island goes;
//  - an island's inert document reference upgrades to an anchor once the
//    resolver names it, and back when it no longer does;
//  - a list code block draws its code, not its fences; spread lists say so;
//  - in Read every island kind renders (a paragraph or list the projection
//    refused draws as <p>/<ul>, not source), and Edit keeps the source; a live
//    mode change re-renders the mounted island;
//  - pm-editor.tsx wires the resolver into its islands, so a reference in an
//    island of the mounted editor upgrades.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, type AnyExtension } from "@tiptap/core";
import { DOMSerializer } from "@tiptap/pm/model";

import { buildPmSchema, listCodeDisplayText, pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { renderBlockHtml } from "../../src/editor/block-render";
import { createIslandCodeEditGate, islandExtensions, type IslandOptions } from "../../src/editor/pm/pm-islands";
import { imageExtensions, type PmImageAssets } from "../../src/editor/pm/pm-image";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { pmModeKey } from "../../src/editor/pm/pm-mode";
import { FRESH_PARSE_METAS } from "../../src/editor/pm/pm-item-loose";
import { PM_HYDRATE_META } from "../../src/editor/pm/pm-hydrate";
import { PM_REPROJECT_META } from "../../src/editor/pm/pm-editor";
import type { AssetLease, DocAssetCache } from "../../src/workspaces/asset-cache";
import type { DocRefResolver } from "../../src/workspaces/doc-ref-resolver";

const TABLE_WITH_IMAGE = "| Shot |\n| ---- |\n| ![Pic](img/a.png) |\n";
const TABLE_WITH_REF = "| Ref |\n| --- |\n| see notes.md#intro |\n";

let editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors) editor.destroy();
  editors = [];
});

function islandDoc(rawText: string, kind = "Table") {
  return { type: "doc", content: [{ type: "opaqueBlock", attrs: { rawText, kind, sourceFrom: 0 } }] };
}

function mount(rawText: string, options: IslandOptions, extra: AnyExtension[] = [], kind = "Table"): Editor {
  const base = pmExtensions().filter(
    (extension) => extension.name !== "opaqueBlock" && (extra.length === 0 || extension.name !== "image")
  );
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [...base, ...islandExtensions(options), ...extra],
    content: islandDoc(rawText, kind),
  });
  editors.push(editor);
  return editor;
}

/** A cache whose leases are counted; `url` is what a fresh acquire holds (null: pending until `settle`). */
function fakeCache(url: string | null) {
  const held = new Map<string, number>();
  const pending: Array<(value: string | null) => void> = [];
  const cache: DocAssetCache = {
    acquire(path: string): AssetLease {
      held.set(path, (held.get(path) ?? 0) + 1);
      let released = false;
      const ready =
        url !== null ? Promise.resolve(url) : new Promise<string | null>((resolve) => pending.push(resolve));
      return {
        url,
        ready,
        release() {
          if (released) return;
          released = true;
          held.set(path, (held.get(path) ?? 1) - 1);
        },
      } as AssetLease;
    },
    invalidate() {},
    dispose() {},
  } as DocAssetCache;
  return { cache, held, settle: (value: string | null) => pending.splice(0).forEach((resolve) => resolve(value)) };
}

function assets(cache: DocAssetCache): PmImageAssets {
  return { currentDocPath: "docs/guide.md", fetchAsset: async () => null, cache };
}

describe("#1460 U4: the Read marker on the ProseMirror root", () => {
  it("is present while the reading gate is on, and follows the gate", () => {
    const readingGate = createIslandCodeEditGate(true);
    const editor = mount(TABLE_WITH_IMAGE, { readingGate });
    expect(editor.view.dom.getAttribute("data-dm-reading")).toBe("true");
    readingGate.set(false);
    expect(editor.view.dom.hasAttribute("data-dm-reading")).toBe(false);
    readingGate.set(true);
    expect(editor.view.dom.getAttribute("data-dm-reading")).toBe("true");
    // The editor's own class is kept beside it.
    expect(editor.view.dom.classList.contains("ProseMirror")).toBe(true);
  });

  it("is never set without a reading gate", () => {
    const editor = mount(TABLE_WITH_IMAGE, {});
    expect(editor.view.dom.hasAttribute("data-dm-reading")).toBe(false);
  });
});

describe("#1460 U4: images inside an island", () => {
  it("leases a document-relative image from the cache and shows it, then releases it with the island", () => {
    const { cache, held } = fakeCache("blob:cached-a");
    const editor = mount(TABLE_WITH_IMAGE, { getAssets: () => assets(cache) });
    const img = editor.view.dom.querySelector(".pm-island-content img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("blob:cached-a");
    expect(img.getAttribute("data-dm-asset-state")).toBe("loaded");
    expect(img.getAttribute("data-dm-asset-path")).toBe("docs/img/a.png");
    expect(held.get("docs/img/a.png")).toBe(1);
    editor.destroy();
    expect(held.get("docs/img/a.png")).toBe(0);
  });

  it("fills a pending lease in when it lands, and marks a failed one", async () => {
    const pending = fakeCache(null);
    const editor = mount(TABLE_WITH_IMAGE, { getAssets: () => assets(pending.cache) });
    const img = editor.view.dom.querySelector(".pm-island-content img") as HTMLImageElement;
    expect(img.hasAttribute("src")).toBe(false);
    pending.settle("blob:late");
    await vi.waitFor(() => expect(img.getAttribute("src")).toBe("blob:late"));

    const failing = fakeCache(null);
    const other = mount(TABLE_WITH_IMAGE, { getAssets: () => assets(failing.cache) });
    const broken = other.view.dom.querySelector(".pm-island-content img") as HTMLImageElement;
    failing.settle(null);
    await vi.waitFor(() => expect(broken.getAttribute("data-dm-asset-state")).toBe("failed"));
    expect(broken.hasAttribute("src")).toBe(false);
  });

  it("without island options, hydrates through the live image extension's assets (pm-editor.tsx's wiring)", () => {
    const { cache } = fakeCache("blob:via-image-ext");
    const editor = mount(TABLE_WITH_IMAGE, {}, imageExtensions({ getAssets: () => assets(cache) }));
    const img = editor.view.dom.querySelector(".pm-island-content img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("blob:via-image-ext");
  });

  it("leaves the image srcless (alt text) when the surface has no assets", () => {
    const editor = mount(TABLE_WITH_IMAGE, { getAssets: () => null });
    const img = editor.view.dom.querySelector(".pm-island-content img") as HTMLImageElement;
    expect(img.hasAttribute("src")).toBe(false);
    expect(img.getAttribute("alt")).toBe("Pic");
  });
});

describe("#1460 U4: document references inside an island", () => {
  it("upgrades a reference the resolver names, and follows a resolver change", () => {
    let resolver: DocRefResolver | null = null;
    const editor = mount(TABLE_WITH_REF, {
      getDocRefResolver: () => resolver,
      getDocRefFromPath: () => "docs/guide.md",
    });
    const content = editor.view.dom.querySelector(".pm-island-content") as HTMLElement;
    expect(content.querySelector("span[data-dm-docref]")).not.toBeNull();
    expect(content.querySelector("a[data-dm-docref]")).toBeNull();

    // The document list loads: the dmReferences refresh is a doc-unchanged
    // transaction, which reaches the island plugin view.
    resolver = { resolveDoc: (_from, token) => (token.path === "notes.md" ? "docs/notes.md" : null), defaultRepo: null };
    editor.view.dispatch(editor.state.tr.setMeta("refresh", true));
    const anchor = content.querySelector("a[data-dm-docref]") as HTMLAnchorElement;
    expect(anchor).not.toBeNull();
    expect(anchor.getAttribute("href")).toBe("/docs/notes.md#intro");
    expect(anchor.getAttribute("data-dm-autolink")).toBe("doc");
    expect(anchor.textContent).toBe("notes.md#intro");
    expect(anchor.hasAttribute("data-sourcepos")).toBe(true);

    resolver = null;
    editor.view.dispatch(editor.state.tr.setMeta("refresh", true));
    expect(content.querySelector("a[data-dm-docref]")).toBeNull();
    const span = content.querySelector("span[data-dm-docref]") as HTMLElement;
    expect(span.hasAttribute("href")).toBe(false);
  });

  it("in Edit, a plain click on an island link does not navigate the tab; in Read it is left to link following", () => {
    const readingGate = createIslandCodeEditGate(false);
    const resolver: DocRefResolver = { resolveDoc: () => "docs/notes.md", defaultRepo: null };
    const editor = mount(TABLE_WITH_REF, {
      readingGate,
      getDocRefResolver: () => resolver,
      getDocRefFromPath: () => "docs/guide.md",
    });
    const anchor = editor.view.dom.querySelector(".pm-island-content a[href]") as HTMLAnchorElement;
    // What the island left of the default, read before this test stops jsdom
    // navigating (it cannot).
    let prevented: boolean | null = null;
    const host = editor.view.dom.parentElement!;
    host.addEventListener("click", (event) => {
      prevented = event.defaultPrevented;
      event.preventDefault();
    });
    const click = (detail = 1): boolean | null => {
      prevented = null;
      anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail }));
      return prevented;
    };
    expect(click()).toBe(true);
    // A keyboard activation (no pointer) is left for link following.
    expect(click(0)).toBe(false);
    readingGate.set(true);
    // No dmReferences plugin in this editor, so nothing follows it here.
    expect(click()).toBe(false);
  });
});

describe("#1460 U4: list code blocks and list spread on the DOM", () => {
  it("draws a list code block's code without its fences, keeping the bytes on data-md-raw", () => {
    const schema = buildPmSchema();
    const node = schema.nodes.listCodeBlock!.create({ rawText: "```sh\nmake build\n  two\n```" });
    const dom = DOMSerializer.fromSchema(schema).serializeNode(node) as HTMLElement;
    expect(dom.querySelector("code")!.textContent).toBe("make build\n  two");
    expect(dom.getAttribute("data-md-raw")).toBe("```sh\nmake build\n  two\n```");
  });

  it("listCodeDisplayText: fences, an indented fence, indented code, and anything else", () => {
    expect(listCodeDisplayText("```\nmake build\n```")).toBe("make build");
    expect(listCodeDisplayText("  ~~~\n  a\n    b\n  ~~~")).toBe("a\n  b");
    expect(listCodeDisplayText("````\nx\n```\n````")).toBe("x\n```");
    expect(listCodeDisplayText("    a\n      b")).toBe("a\n  b");
    expect(listCodeDisplayText("```\r\nx\r\n```")).toBe("x");
    expect(listCodeDisplayText("plain")).toBe("plain");
  });

  it("marks a loose list's items, and leaves a tight list's bare", () => {
    const schema = buildPmSchema();
    const serializer = DOMSerializer.fromSchema(schema);
    const html = (source: string): HTMLElement => {
      const host = document.createElement("div");
      host.appendChild(serializer.serializeFragment(parseMarkdownToPm(source, schema).doc.content));
      return host;
    };
    const tight = html("- a\n- b\n");
    expect(tight.querySelectorAll("li")).toHaveLength(2);
    expect(tight.querySelector("li[data-md-spread], li[data-md-item-spread]")).toBeNull();
    const loose = html("- a\n\n- b\n");
    expect(loose.querySelectorAll("li[data-md-spread]")).toHaveLength(2);
    const itemSpread = html("- a\n\n  b\n");
    expect(itemSpread.querySelector("li[data-md-item-spread]")).not.toBeNull();
  });

  // #1476: Read's tight-list rule (styles.css) must call a list loose exactly
  // when the markdown renderer does (mdast's any-gap `listItem.spread`), not
  // when the serializer joins every gap (`mdItemSpread`, every gap blank).
  it("draws a list tight in Read exactly when the markdown renderer does, a mixed item included", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, "../../src/styles.css"), "utf8").replace(/\s+/g, " ");
    const rule = /\.ProseMirror\[data-dm-reading\] :is\(ul, ol\):not\(:has\(([^)]*)\)\) > li > p/.exec(css);
    expect(rule).not.toBeNull();
    const looseFlags = [...rule![1]!.matchAll(/li\[([a-z-]+)\]/g)].map((match) => match[1]!);
    expect(looseFlags.length).toBeGreaterThan(0);
    const schema = buildPmSchema();
    const serializer = DOMSerializer.fromSchema(schema);
    const pmLoose = (source: string): boolean => {
      const host = document.createElement("div");
      host.appendChild(serializer.serializeFragment(parseMarkdownToPm(source, schema).doc.content));
      const list = host.querySelector(":scope > ul, :scope > ol")!;
      expect(list).not.toBeNull();
      return [...list.children].some((item) => looseFlags.some((flag) => item.hasAttribute(flag)));
    };
    const rendererLoose = (source: string): boolean => {
      const host = document.createElement("div");
      host.innerHTML = renderBlockHtml(source, 0);
      const list = host.querySelector("[data-dm-render-root] > ul, [data-dm-render-root] > ol")!;
      expect(list).not.toBeNull();
      return list.querySelector(":scope > li > p") !== null;
    };
    for (const [source, loose] of [
      ["- a\n- b\n", false],
      ["- a\n\n- b\n", true],
      ["- a\n\n  b\n", true],
      ["- a\n\n  b\n  - c\n", true],
      ["- a\n  b\n\n  - c\n", true],
      ["- a\n\n  - b\n  - c\n", true],
      ["- a\n\n  b\n  - c\n- d\n", true],
      ["1. a\n\n   b\n   - c\n", true],
      ["- a\n  - b\n  - c\n", false],
    ] as const) {
      expect(parseMarkdownToPm(source, schema).doc.firstChild?.type.name, source).toMatch(/List$/);
      expect(rendererLoose(source), source).toBe(loose);
      expect(pmLoose(source), source).toBe(loose);
    }
  });

  it("keeps the nested tight list of a mixed item tight", () => {
    const schema = buildPmSchema();
    const host = document.createElement("div");
    host.appendChild(
      DOMSerializer.fromSchema(schema).serializeFragment(parseMarkdownToPm("- a\n\n  b\n  - c\n", schema).doc.content)
    );
    const nested = host.querySelector("ul ul")!;
    expect(nested).not.toBeNull();
    expect(nested.querySelector("li[data-md-spread], li[data-md-item-spread], li[data-md-item-loose]")).toBeNull();
  });
});

// #1476: `mdItemLoose` is read from the source at parse time and nothing
// writes it back, so an Edit change can leave it saying the opposite of the
// bytes the change saves. Entering Read re-derives it from those bytes.
describe("#1476: Read's loose-list flag follows an Edit change", () => {
  const rendererLoose = (bytes: string): boolean => {
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(bytes, 0);
    const list = host.querySelector("[data-dm-render-root] > ul, [data-dm-render-root] > ol")!;
    expect(list).not.toBeNull();
    return list.querySelector(":scope > li > p") !== null;
  };
  /** Whether Read draws the editor's first (top-level) list loose: any of its items carries a loose flag. */
  const readLoose = (editor: Editor): boolean => {
    const list = editor.state.doc.firstChild!;
    expect(list.type.name).toMatch(/List$/);
    let loose = false;
    list.forEach((item) => {
      if (item.attrs["mdSpread"] || item.attrs["mdItemSpread"] || item.attrs["mdItemLoose"]) loose = true;
    });
    return loose;
  };
  const editorFor = (source: string): Editor => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: pmExtensions(),
      content: parseMarkdownToPm(source, buildPmSchema()).doc.toJSON(),
    });
    editors.push(editor);
    editor.view.dispatch(editor.state.tr.setMeta(pmModeKey, "edit").setMeta("addToHistory", false));
    return editor;
  };
  const enterRead = (editor: Editor): void => {
    editor.view.dispatch(editor.state.tr.setMeta(pmModeKey, "view").setMeta("addToHistory", false));
  };
  /** The position of the item's `index`th child, inside the first list's first item. */
  const itemChildPos = (editor: Editor, index: number): number => {
    const item = editor.state.doc.firstChild!.firstChild!;
    let pos = 2;
    for (let i = 0; i < index; i++) pos += item.child(i).nodeSize;
    return pos;
  };

  it("drops the flag when an edit removes the item's only blank gap", () => {
    const editor = editorFor("- a\n\n  b\n  - c\n");
    expect(readLoose(editor)).toBe(true);
    const at = itemChildPos(editor, 1);
    expect(editor.state.doc.nodeAt(at)?.textContent).toBe("b");
    editor.view.dispatch(editor.state.tr.delete(at, at + editor.state.doc.nodeAt(at)!.nodeSize));
    const bytes = serializeBlockNode(editor.state.doc.firstChild!);
    expect(bytes).toBe("- a\n  - c");
    enterRead(editor);
    expect(rendererLoose(bytes)).toBe(false);
    expect(readLoose(editor)).toBe(false);
    // Display only: the bytes are what they were, and the refresh is not an undo step.
    expect(serializeBlockNode(editor.state.doc.firstChild!)).toBe(bytes);
    expect(editor.can().undo()).toBe(true);
    editor.commands.undo();
    expect(serializeBlockNode(editor.state.doc.firstChild!)).toBe("- a\n\n  b\n  - c");
  });

  it("sets the flag when an edit gives the item a blank gap", () => {
    const editor = editorFor("- a\n  - b\n");
    expect(readLoose(editor)).toBe(false);
    const end = itemChildPos(editor, 2);
    editor.view.dispatch(editor.state.tr.insert(end, editor.schema.nodes.paragraph!.create(null, editor.schema.text("c"))));
    const bytes = serializeBlockNode(editor.state.doc.firstChild!);
    expect(bytes).toBe("- a\n  - b\n\n  c");
    enterRead(editor);
    expect(rendererLoose(bytes)).toBe(true);
    expect(readLoose(editor)).toBe(true);
  });

  it("names the fresh-parse metas the editor and the hydration really use", () => {
    expect(FRESH_PARSE_METAS).toContain(PM_HYDRATE_META);
    expect(FRESH_PARSE_METAS).toContain(PM_REPROJECT_META);
  });

  it("keeps the flag through an edit that keeps the gap", () => {
    const editor = editorFor("- a\n\n  b\n  - c\n");
    editor.view.dispatch(editor.state.tr.insertText("x", 4));
    const bytes = serializeBlockNode(editor.state.doc.firstChild!);
    expect(bytes).toBe("- ax\n\n  b\n  - c");
    enterRead(editor);
    expect(rendererLoose(bytes)).toBe(true);
    expect(readLoose(editor)).toBe(true);
  });
});

describe("#1460 U4: every island kind renders in Read", () => {
  // A marker comment glued to the prose: what demotes a block to an island.
  const MARKER = '<!-- @draftmesh{"id":"m1","type":"comment","body":"hi"} -->';
  const PARAGRAPH = `Some **bold** prose.${MARKER}`;
  const LIST = `- one\n- **two**${MARKER}`;

  it("draws a refused paragraph as <p> in Read and as its source in Edit, and flips on a live mode change", () => {
    const readingGate = createIslandCodeEditGate(true);
    const editor = mount(PARAGRAPH, { readingGate }, [], "Paragraph");
    const island = editor.view.dom.querySelector(".pm-island") as HTMLElement;
    const read = (): HTMLElement => island.querySelector(".pm-island-content") as HTMLElement;
    expect(read().querySelector("p strong")?.textContent).toBe("bold");
    expect(read().querySelector("pre")).toBeNull();
    expect(read().textContent).not.toContain("@draftmesh");
    // Chrome stays hidden in Read.
    expect(island.querySelector(".pm-island-notice")).toBeNull();
    expect(island.querySelector(".pm-island-edit-btn")).toBeNull();

    readingGate.set(false);
    expect(read().querySelector("p")).toBeNull();
    expect(read().querySelector("pre")?.textContent).toBe("Some **bold** prose.");
    expect(island.querySelector(".pm-island-notice")).not.toBeNull();

    readingGate.set(true);
    expect(read().querySelector("p strong")?.textContent).toBe("bold");
    expect(read().querySelector("pre")).toBeNull();
  });

  it("draws a refused list as <ul> in Read and as its source in Edit, starting in Edit", () => {
    const readingGate = createIslandCodeEditGate(false);
    const editor = mount(LIST, { readingGate }, [], "BulletList");
    const read = (): HTMLElement => editor.view.dom.querySelector(".pm-island-content") as HTMLElement;
    expect(read().querySelector("ul")).toBeNull();
    expect(read().querySelector("pre")?.textContent).toBe("- one\n- **two**");

    readingGate.set(true);
    const items = read().querySelectorAll("ul > li");
    expect(items).toHaveLength(2);
    expect(items[1]!.querySelector("strong")?.textContent).toBe("two");
    expect(read().textContent).not.toContain("@draftmesh");

    readingGate.set(false);
    expect(read().querySelector("ul")).toBeNull();
    expect(read().querySelector("pre")).not.toBeNull();
  });

});
