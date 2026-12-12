// @vitest-environment jsdom
//
// Issue #883 (spec D5, G2; AC 6, 7): autodetected references on the Edit /
// Suggest (ProseMirror) surfaces are display-only decorations — the PM doc and
// its serialisation never change — and a reference or an explicit link is
// followed on a plain click in Suggest, on ⌘/Ctrl-click in Edit.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { serializeMarker, type Annotation } from "@draftmesh/contracts";
import type { Editor } from "@tiptap/core";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { pmDocRefDecorations } from "../../src/editor/pm/pm-dm-references";
import { createDocRefResolver, type DocRefResolver } from "../../src/workspaces/doc-ref-resolver";
import { detectMac } from "../../src/ui/document-commands";

// jsdom has no layout engine — same minimal polyfills as the other PM tests.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const IS_MAC = detectMac();

function resolverFor(paths: string[]): DocRefResolver {
  return createDocRefResolver({ docs: paths.map((path) => ({ path })), complete: true });
}

function commentMarker(): string {
  const annotation: Annotation = {
    type: "comment",
    id: "01JREFMARKER0000000000000A",
    author: "maya",
    status: "open",
    replies: [],
    payload: { text: "see notes.md" },
    spliceByteOffset: 0,
  };
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
  return ser.marker;
}

interface MountProps {
  source: string;
  resolver?: DocRefResolver | null;
  fromPath?: string | null;
  mode?: "suggest";
  onFollowLink?: (href: string) => boolean | void;
}

async function mount(props: MountProps): Promise<{
  ref: React.RefObject<PmEditorHandle | null>;
  container: HTMLElement;
  editor: Editor;
  rerender: (next: Partial<MountProps>) => Promise<void>;
}> {
  const ref = createRef<PmEditorHandle>();
  const view = (p: MountProps) => (
    <PmEditor
      ref={ref}
      source={p.source}
      mode={p.mode}
      docRefResolver={p.resolver}
      docRefFromPath={p.fromPath === undefined ? "index.md" : p.fromPath}
      onFollowLink={p.onFollowLink}
    />
  );
  const result = await act(async () => render(view(props)));
  const editor = ref.current?.editor;
  if (!editor) throw new Error("editor did not mount");
  return {
    ref,
    container: result.container,
    editor,
    rerender: async (next) => {
      await act(async () => result.rerender(view({ ...props, ...next })));
    },
  };
}

/** The PM position of the `nth` character of `needle`'s first occurrence. */
function posOf(editor: Editor, needle: string, nth = 1): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText) {
      const i = (node.text ?? "").indexOf(needle);
      if (i !== -1) found = pos + i + nth;
    }
    return true;
  });
  if (found === -1) throw new Error(`"${needle}" not in doc`);
  return found;
}

function autolinks(container: HTMLElement): Array<{ text: string; href: string | null; title: string | null }> {
  return Array.from(container.querySelectorAll(".dm-autolink")).map((el) => ({
    text: el.textContent ?? "",
    href: el.getAttribute("data-dm-ref-href"),
    title: el.getAttribute("title"),
  }));
}

function click(
  editor: Editor,
  pos: number,
  init: { modifier?: boolean; target?: Element } = {}
): boolean {
  const event = new MouseEvent("mouseup", {
    button: 0,
    metaKey: init.modifier === true && IS_MAC,
    ctrlKey: init.modifier === true && !IS_MAC,
  });
  if (init.target !== undefined) Object.defineProperty(event, "target", { value: init.target });
  const view = editor.view;
  return view.someProp("handleClick", (f) => f(view, pos, event)) === true;
}

describe("pm-dm-references decorations", () => {
  it("decorates a resolvable doc reference and a GitHub reference, never an unresolvable one", async () => {
    const { container } = await mount({
      source: "See notes.md and missing.md and owner/repo#5 today.\n",
      resolver: resolverFor(["notes.md", "other.md"]),
    });

    const title = IS_MAC ? "⌘-click to open" : "Ctrl-click to open";
    expect(autolinks(container)).toEqual([
      { text: "notes.md", href: "/notes.md", title },
      { text: "owner/repo#5", href: "https://github.com/owner/repo/issues/5", title },
    ]);
    // Decorations, not marks: the doc carries no link mark.
    expect(container.querySelector("a")).toBeNull();
  });

  it("uses the Suggest title in capture mode", async () => {
    const { container } = await mount({
      source: "See notes.md.\n",
      resolver: resolverFor(["notes.md"]),
      mode: "suggest",
    });
    expect(autolinks(container)).toEqual([{ text: "notes.md", href: "/notes.md", title: "Open" }]);
  });

  it("decorates a bare #N only under the document's default repository (frontmatter)", async () => {
    const withRepo = await mount({
      source: "---\nrepository: acme/widgets\n---\n\nFixed in #12 and #ff8800.\n",
      resolver: resolverFor([]),
    });
    expect(autolinks(withRepo.container)).toEqual([
      expect.objectContaining({ text: "#12", href: "https://github.com/acme/widgets/issues/12" }),
    ]);
    cleanup();
    const without = await mount({ source: "Fixed in #12.\n", resolver: resolverFor([]) });
    expect(autolinks(without.container)).toEqual([]);
  });

  it("lights up a doc reference when the resolver arrives after mount, without a doc change", async () => {
    const onEditorUpdate = vi.fn();
    const m = await mount({ source: "See notes.md.\n", resolver: null });
    m.editor.on("update", onEditorUpdate);
    expect(autolinks(m.container)).toEqual([]);

    await m.rerender({ resolver: resolverFor(["notes.md"]) });
    expect(autolinks(m.container).map((l) => l.text)).toEqual(["notes.md"]);
    expect(onEditorUpdate).not.toHaveBeenCalled();
    expect(m.ref.current?.serialize()).toBe("See notes.md.\n");
  });

  it("decorates a reference typed into the document, as decoration only", async () => {
    const m = await mount({ source: "First paragraph.\n\nSecond.\n", resolver: resolverFor(["notes.md"]) });
    expect(autolinks(m.container)).toEqual([]);
    await act(async () => {
      m.editor.commands.insertContentAt(posOf(m.editor, "Second.", 7), " see notes.md now");
    });
    expect(autolinks(m.container).map((l) => l.text)).toEqual(["notes.md"]);
    expect(m.ref.current?.serialize()).toBe("First paragraph.\n\nSecond. see notes.md now\n");
  });

  it("drops a decoration when an edit inside its own block breaks the reference", async () => {
    const onFollowLink = vi.fn(() => true);
    const m = await mount({ source: "See notes.md today.\n", resolver: resolverFor(["notes.md"]), onFollowLink });
    expect(autolinks(m.container).map((l) => l.text)).toEqual(["notes.md"]);
    const inside = posOf(m.editor, "notes.md", 3);

    await act(async () => {
      m.editor.commands.insertContentAt(posOf(m.editor, "notes.md", 8), "x");
    });
    expect(autolinks(m.container)).toEqual([]);
    expect(pmDocRefDecorations(m.editor.state)).toEqual([]);
    expect(click(m.editor, inside, { modifier: true })).toBe(false);
    expect(onFollowLink).not.toHaveBeenCalled();
  });

  it("AC 6: a reference-heavy document serialises byte-identically after mount and after an edit elsewhere", async () => {
    const source =
      "# Plan for notes.md\n\n" +
      "Read product/overview.md, ../specs/x-design.md and notes.md#setup first.\n\n" +
      "Tracked in ExampleCo/draftmesh_example#312 and vercel/next.js#123; bare #12 too.\n\n" +
      "Code `x.md` and `owner/repo#9` stay literal; an [explicit notes.md](other.md) link stays as written.\n\n" +
      `A comment${commentMarker()} sits next to notes.md here.\n\n` +
      "- list item names notes.md\n- and owner/repo#7\n\n" +
      "> quoted notes.md\n\n" +
      "Tail.\n";
    const m = await mount({
      source,
      resolver: resolverFor(["guides/notes.md", "product/overview.md", "specs/x-design.md", "guides/x.md", "other.md"]),
      fromPath: "guides/index.md",
    });

    const texts = autolinks(m.container).map((l) => l.text);
    expect(texts).toEqual([
      "notes.md",
      "../specs/x-design.md",
      "notes.md#setup",
      "ExampleCo/draftmesh_example#312",
      "vercel/next.js#123",
      "notes.md",
      "notes.md",
      "owner/repo#7",
      "notes.md",
    ]);
    // `product/overview.md` resolves against guides/ — not listed, so text.
    expect(texts).not.toContain("product/overview.md");
    expect(texts).toContain("../specs/x-design.md");
    expect(texts).toContain("notes.md#setup");
    expect(texts).toContain("ExampleCo/draftmesh_example#312");
    expect(texts).toContain("vercel/next.js#123");
    // Inline code and an explicit link's text are never decorated.
    expect(texts).not.toContain("x.md");
    expect(texts).not.toContain("owner/repo#9");
    expect(texts).not.toContain("explicit notes.md");
    expect(m.ref.current?.serialize()).toBe(source);

    await act(async () => {
      m.editor.commands.insertContentAt(posOf(m.editor, "Tail.", 5), "!");
    });
    expect(m.ref.current?.serialize()).toBe(source.replace("Tail.\n", "Tail.!\n"));
    expect(autolinks(m.container).map((l) => l.text)).toEqual(texts);
  });
});

describe("pm-dm-references link following", () => {
  it("Edit: ⌘/Ctrl-click on a reference follows it; a plain click does not", async () => {
    const onFollowLink = vi.fn(() => true);
    const m = await mount({ source: "See notes.md today.\n", resolver: resolverFor(["notes.md"]), onFollowLink });
    const pos = posOf(m.editor, "notes.md", 3);

    expect(click(m.editor, pos)).toBe(false);
    expect(onFollowLink).not.toHaveBeenCalled();

    expect(click(m.editor, pos, { modifier: true })).toBe(true);
    expect(onFollowLink).toHaveBeenCalledWith("/notes.md");
  });

  it("Edit: the clicked element decides in a real browser — the decoration span, not plain text", async () => {
    const onFollowLink = vi.fn(() => true);
    const m = await mount({ source: "See notes.md today.\n", resolver: resolverFor(["notes.md"]), onFollowLink });
    const span = m.container.querySelector(".dm-autolink")!;
    const paragraph = m.container.querySelector("p")!;

    // The position says "inside the token", but the target is plain text.
    expect(click(m.editor, posOf(m.editor, "notes.md", 3), { modifier: true, target: paragraph })).toBe(false);
    expect(onFollowLink).not.toHaveBeenCalled();

    expect(click(m.editor, posOf(m.editor, "today"), { modifier: true, target: span })).toBe(true);
    expect(onFollowLink).toHaveBeenCalledWith("/notes.md");
  });

  it("Edit: a click outside any reference never follows", async () => {
    const onFollowLink = vi.fn(() => true);
    const m = await mount({ source: "See notes.md today.\n", resolver: resolverFor(["notes.md"]), onFollowLink });
    expect(click(m.editor, posOf(m.editor, "today", 2), { modifier: true })).toBe(false);
    expect(onFollowLink).not.toHaveBeenCalled();
  });

  it("Suggest: a plain click on a reference follows it", async () => {
    const onFollowLink = vi.fn(() => true);
    const m = await mount({
      source: "Tracked in owner/repo#5 now.\n",
      resolver: resolverFor([]),
      mode: "suggest",
      onFollowLink,
    });
    expect(click(m.editor, posOf(m.editor, "owner/repo#5", 2))).toBe(true);
    expect(onFollowLink).toHaveBeenCalledWith("https://github.com/owner/repo/issues/5");
  });

  it("an explicit link mark follows under the same rule (G2)", async () => {
    const onFollowLink = vi.fn(() => true);
    const edit = await mount({ source: "Go [to the other](other.md) page.\n", resolver: resolverFor([]), onFollowLink });
    const pos = posOf(edit.editor, "to the other", 4);
    expect(click(edit.editor, pos)).toBe(false);
    expect(onFollowLink).not.toHaveBeenCalled();
    expect(click(edit.editor, pos, { modifier: true })).toBe(true);
    expect(onFollowLink).toHaveBeenLastCalledWith("other.md");
    expect(edit.ref.current?.serialize()).toBe("Go [to the other](other.md) page.\n");
    cleanup();

    onFollowLink.mockClear();
    const suggest = await mount({
      source: "Go [to the other](other.md) page.\n",
      resolver: resolverFor([]),
      mode: "suggest",
      onFollowLink,
    });
    expect(click(suggest.editor, posOf(suggest.editor, "to the other", 4))).toBe(true);
    expect(onFollowLink).toHaveBeenCalledWith("other.md");
  });

  it("a link the caller declines (returns false) falls through to the caret", async () => {
    const onFollowLink = vi.fn(() => false);
    const m = await mount({ source: "Mail [us](mailto:a@b.c) now.\n", resolver: resolverFor([]), onFollowLink });
    expect(click(m.editor, posOf(m.editor, "us", 1), { modifier: true })).toBe(false);
    expect(onFollowLink).toHaveBeenCalledWith("mailto:a@b.c");
  });

  it("exposes the decorations for inspection", async () => {
    const m = await mount({ source: "See notes.md.\n", resolver: resolverFor(["notes.md"]) });
    const decos = pmDocRefDecorations(m.editor.state);
    expect(decos).toHaveLength(1);
    expect(m.editor.state.doc.textBetween(decos[0]!.from, decos[0]!.to)).toBe("notes.md");
  });
});
