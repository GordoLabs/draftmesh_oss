// @vitest-environment jsdom
//
// #501: every keystroke re-rendered the whole DocumentView and, with the
// comments panel open, every chip — pushing every comment body and reply back
// through react-markdown, and (for a body with an @mention) rebuilding its DOM
// because `buildMentionComponents` minted new component types per render.
// AnnotationChip and CommentMarkdown are now React.memo'd, DocumentView hands
// the chips fixed-identity props, and the mention components are memoized by
// the mention names. These cases pin both halves: an unrelated re-render
// re-renders nothing it does not have to, and a REAL change (body, selection,
// status, handler presence) still reaches the chip that shows it.

import { vi } from "vitest";

// Count markdown pipeline runs per body: CommentMarkdown renders ReactMarkdown
// exactly once per CommentMarkdown render.
const mdRenders = vi.hoisted(() => ({ byContent: new Map<string, number>() }));
vi.mock("react-markdown", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-markdown")>();
  const Original = original.default;
  function CountingMarkdown(props: Parameters<typeof Original>[0]) {
    const key = String(props.children ?? "");
    mdRenders.byContent.set(key, (mdRenders.byContent.get(key) ?? 0) + 1);
    return Original(props);
  }
  return { ...original, default: CountingMarkdown };
});

// Count AnnotationChip renders per anchor: the chip calls `anchorDisplayText`
// once per render for a marker that carries an anchor.
const chipRenders = vi.hoisted(() => ({ byAnchor: new Map<string, number>() }));
vi.mock("../src/workspaces/anchor-display", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/workspaces/anchor-display")>();
  return {
    ...original,
    anchorDisplayText: (quote: string) => {
      chipRenders.byAnchor.set(quote, (chipRenders.byAnchor.get(quote) ?? 0) + 1);
      return original.anchorDisplayText(quote);
    },
  };
});

// Count DocumentView renders: it calls `useMarkerOpAdopt` exactly once per render.
const dvRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/workspaces/use-marker-op-adopt", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/workspaces/use-marker-op-adopt")>();
  return {
    ...original,
    useMarkerOpAdopt: ((...args: Parameters<typeof original.useMarkerOpAdopt>) => {
      dvRenders.count += 1;
      return original.useMarkerOpAdopt(...args);
    }) as typeof original.useMarkerOpAdopt,
  };
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { App } from "../src/App";
import { AnnotationChip } from "../src/ui/annotation-chip";
import { CommentMarkdown } from "../src/ui/comment-markdown";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { resetThreadFilters } from "../src/ui/comments-filter-memory";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

const mdCount = (content: string): number => mdRenders.byContent.get(content) ?? 0;
const chipCount = (anchor: string): number => chipRenders.byAnchor.get(anchor) ?? 0;

beforeEach(() => {
  mdRenders.byContent.clear();
  chipRenders.byAnchor.clear();
});

afterEach(() => {
  cleanup();
  resetThreadFilters();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

// ---------------------------------------------------------------------------
// DocumentView: a keystroke with the comments panel open
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSMEMO501000000000000A", path: "/Users/memo/panel-501" });
const DOC_PATH = "notes.md";
const DOC_CONTENT = "# Notes\n\nalpha one here\n\nbeta two here\n\ngamma three here\n";

const BOB: PrincipalRef = { name: "Bob", principalId: "p-bob" };
const BODY_A = "first **body**";
const BODY_B = "second body, ping @Bob please";
const BODY_C = "third body";

function panelMarkers(): Annotation[] {
  return [
    marker({ id: "c-a", anchor: "alpha one", payload: { text: BODY_A }, spliceByteOffset: 10 }),
    marker({
      id: "c-b",
      anchor: "beta two",
      payload: { text: BODY_B },
      mentions: [BOB],
      spliceByteOffset: 26,
    }),
    marker({ id: "c-c", anchor: "gamma three", payload: { text: BODY_C }, spliceByteOffset: 41 }),
  ];
}

async function openDocWithPanel(): Promise<void> {
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, markers: panelMarkers(), versionId: "V0" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 512, modifiedAt: "2026-06-14T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes("panel-501"));
    const btn = option?.querySelector("button");
    if (!btn) throw new Error("no workspace option");
    fireEvent.click(btn);
  });
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(DOC_PATH));
    if (!leaf) throw new Error("no leaf treeitem");
    fireEvent.click(leaf);
  });
  const toggle = await screen.findByRole("button", { name: /Comments, 3 open/ });
  await act(async () => {
    fireEvent.click(toggle);
  });
  await screen.findByRole("list", { name: "Comments" });
  // Let the open settle (participant sweep, deferred effects) before counting.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  await waitFor(() => expect(mdCount(BODY_B)).toBeGreaterThan(0));
}

/** #1461 U5.3: the CM6 buffer is a live surface only in Code (Read, Suggest
 *  and Edit are the ProseMirror view, which no longer feeds it), so this types
 *  there — where every keystroke still re-renders DocumentView. */
async function typeInBuffer(text: string): Promise<void> {
  ensureCodeView();
  const view = getCmView(document);
  await act(async () => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
}

describe("#501: DocumentView — a keystroke does not re-render unchanged chips", () => {
  it("typing re-renders DocumentView but no chip and no comment body", async () => {
    await openDocWithPanel();
    const pillBefore = document.querySelector("[data-dm-mention-pill]");
    expect(pillBefore?.textContent).toBe("@Bob");
    const mdAtOpen = [BODY_A, BODY_B, BODY_C].map(mdCount);
    // A dirty buffer keeps reply controls available; writes wait for the
    // latest save. Typing must leave the unchanged comment bodies memoized.
    const list = screen.getByRole("list", { name: "Comments" });
    expect(within(list).queryAllByRole("button", { name: "Reply" })).toHaveLength(3);
    await typeInBuffer("W");
    expect(within(list).queryAllByRole("button", { name: "Reply" })).toHaveLength(3);
    expect([BODY_A, BODY_B, BODY_C].map(mdCount)).toEqual(mdAtOpen);
    const chipsBefore = ["alpha one", "beta two", "gamma three"].map(chipCount);
    const mdBefore = [BODY_A, BODY_B, BODY_C].map(mdCount);
    const dvBefore = dvRenders.count;

    for (const ch of ["X", "Y", "Z"]) await typeInBuffer(ch);

    // The keystrokes really reached DocumentView's state.
    expect(getCmView(document).state.doc.toString()).toContain("WXYZ");
    expect(dvRenders.count).toBeGreaterThan(dvBefore);

    expect(["alpha one", "beta two", "gamma three"].map(chipCount)).toEqual(chipsBefore);
    expect([BODY_A, BODY_B, BODY_C].map(mdCount)).toEqual(mdBefore);
    // The @mention body kept its DOM.
    expect(document.querySelector("[data-dm-mention-pill]")).toBe(pillBefore);
  });

  it("selecting a chip re-renders THAT chip (and only the chips whose `selected` flipped)", async () => {
    await openDocWithPanel();
    const list = screen.getByRole("list", { name: "Comments" });
    const before = ["alpha one", "beta two", "gamma three"].map(chipCount);
    const mdBefore = [BODY_A, BODY_B, BODY_C].map(mdCount);

    await act(async () => {
      fireEvent.click(within(list).getByRole("button", { name: "Navigate to comment 2 in document" }));
    });

    await waitFor(() => expect(chipCount("beta two")).toBeGreaterThan(before[1]!));
    // The unselected, unchanged chips did not re-render…
    expect(chipCount("alpha one")).toBe(before[0]);
    expect(chipCount("gamma three")).toBe(before[2]);
    // …and the selected chip's body did not go back through markdown: its
    // content and mentions are unchanged.
    expect([BODY_A, BODY_B, BODY_C].map(mdCount)).toEqual(mdBefore);
  });
});

// ---------------------------------------------------------------------------
// AnnotationChip: shallow memo still sees every real change
// ---------------------------------------------------------------------------

describe("#501: AnnotationChip memo", () => {
  const onResolve = (): void => {};

  it("skips an identical-props re-render and re-renders on body, status, selection and handler changes", () => {
    const m = marker({ id: "m-1", anchor: "memo anchor", payload: { text: "body one" } });
    const { rerender } = render(<AnnotationChip marker={m} onResolve={onResolve} now={0} />);
    expect(chipCount("memo anchor")).toBe(1);
    expect(mdCount("body one")).toBe(1);

    rerender(<AnnotationChip marker={m} onResolve={onResolve} now={0} />);
    expect(chipCount("memo anchor")).toBe(1);
    expect(mdCount("body one")).toBe(1);

    // A changed body re-renders the chip AND its markdown.
    const edited = { ...m, payload: { text: "body two" } };
    rerender(<AnnotationChip marker={edited} onResolve={onResolve} now={0} />);
    expect(chipCount("memo anchor")).toBe(2);
    expect(mdCount("body two")).toBe(1);
    expect(screen.getByText("body two")).not.toBeNull();

    // Selection re-renders the chip (the body's markdown stays memoized).
    rerender(<AnnotationChip marker={edited} onResolve={onResolve} now={0} selected />);
    expect(chipCount("memo anchor")).toBe(3);
    expect(mdCount("body two")).toBe(1);

    // A status change reaches the chip.
    const resolved: Annotation = { ...edited, status: "resolved" };
    rerender(<AnnotationChip marker={resolved} onResolve={onResolve} now={0} selected />);
    expect(chipCount("memo anchor")).toBe(4);

    // Withdrawing a handler (the host's `annotatingDisabled` gate) re-renders.
    rerender(<AnnotationChip marker={resolved} now={0} selected />);
    expect(chipCount("memo anchor")).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// CommentMarkdown: memo + mention components memoized by name
// ---------------------------------------------------------------------------

describe("#501: CommentMarkdown memo", () => {
  it("an identical re-render skips the markdown pipeline; a changed body does not", () => {
    const mentions = [BOB];
    const { rerender } = render(<CommentMarkdown content="hello @Bob" mentions={mentions} />);
    expect(mdCount("hello @Bob")).toBe(1);
    rerender(<CommentMarkdown content="hello @Bob" mentions={mentions} />);
    expect(mdCount("hello @Bob")).toBe(1);
    rerender(<CommentMarkdown content="hello again @Bob" mentions={mentions} />);
    expect(mdCount("hello again @Bob")).toBe(1);
    expect(screen.getByText("@Bob")).not.toBeNull();
  });

  it("an @mention body keeps its DOM nodes when re-rendered with an equal, fresh mentions array", () => {
    const { container, rerender } = render(<CommentMarkdown content="hi @Bob there" mentions={[BOB]} />);
    const p = container.querySelector("p");
    const pill = container.querySelector("[data-dm-mention-pill]");
    expect(pill?.textContent).toBe("@Bob");

    // A fresh array with the same names — what a marker reload hands back.
    rerender(<CommentMarkdown content="hi @Bob there" mentions={[{ ...BOB }]} />);
    expect(mdCount("hi @Bob there")).toBe(2);
    expect(container.querySelector("p")).toBe(p);
    expect(container.querySelector("[data-dm-mention-pill]")).toBe(pill);
  });

  it("a changed mention set still re-highlights (routed → unrouted)", () => {
    const { container, rerender } = render(<CommentMarkdown content="hi @Bob" mentions={[BOB]} />);
    expect(container.querySelector("[data-dm-mention-unrouted]")).toBeNull();
    rerender(<CommentMarkdown content="hi @Bob" mentions={[{ name: "Bob" }]} />);
    expect(container.querySelector("[data-dm-mention-unrouted]")).not.toBeNull();
    rerender(<CommentMarkdown content="hi @Bob" mentions={[]} />);
    expect(container.querySelector("[data-dm-mention-pill]")).toBeNull();
  });
});
