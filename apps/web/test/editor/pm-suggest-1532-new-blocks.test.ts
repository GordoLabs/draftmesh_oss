// #1532 items 2 and 3 in Suggest mode: a suggestion made in a block the
// build round touched is anchored, sent and ACCEPTED through the real host
// (BackendDocStore: addMarker → decideSuggestion accept), and the accepted
// bytes are exactly the intended edit, or the region is refused before it is
// sent. Never wrong bytes.
//
//  - Item 2: a list with an empty item (`-`, `2.`) projects as an editable
//    list, so a person can type into the empty item in Suggest mode.
//  - Item 3: text typed after a comment chip on its own line. The line that
//    results stays a read-only island on reload (md-to-pm-reload-editable),
//    so the Suggest edit here is the one a person can make: typing after the
//    chip in the chip-only paragraph.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestVersionBackend } from "../../../../test/helpers/version-store-fixture";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { snapshotRegion, type SuggestPayloadDescriptor } from "../../src/editor/pm/pm-suggest-payload";
import { buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";

const schema = buildPmSchema();

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const principal: DocPrincipal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" };
afterAll(async () => {
  vi.restoreAllMocks();
});

async function freshStore(): Promise<DocStore> {
  const backend = createTestVersionBackend();
  return createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-1532-suggest",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Tester", email: "p-tester@draftmesh.internal" },
  });
}

async function readContent(store: DocStore): Promise<string> {
  const read = (await (store.read as (path: string, who: DocPrincipal) => Promise<unknown>)("doc.md", principal)) as {
    ok: boolean;
    value?: { content: string };
  };
  if (!read.ok || read.value === undefined) throw new Error("read failed");
  return read.value.content;
}

type Outcome = ({ accepted: string } | { refused: string }) & { source: string };

/**
 * Load `body` into a real store, type `text` at the position `at` picks in
 * Suggest mode, snapshot every pending region, send each (the wire body
 * pm-suggest-flush sends) and accept it. The accepted bytes, or the refusal.
 */
// The host re-stamps a marker it is given (author, principal, status), so the
// stored source, returned with the outcome, is the base the edit applies to.
async function suggestAndAccept(body: string, at: (doc: PMNode) => number, text: string): Promise<Outcome> {
  const store = await freshStore();
  const created = await store.save("doc.md", { content: body, baseVersionId: "" } as never, principal);
  if (!created.ok) throw new Error("write failed");
  let version = created.value.versionId;
  const source = await readContent(store);
  if (!body.includes("<!--")) expect(source).toBe(body);
  const parse = parseMarkdownToPm(source, schema);
  const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const pos = at(parse.doc);
  const tr = buildTypeOverTr(state0, pos, pos, text);
  if (tr === null) return { source, refused: "capture refused" };
  const state = state0.apply(tr);
  const regions = scanPendingRegions(state.doc);
  expect(regions.length).toBe(1);
  const outcome = snapshotRegion(state.doc, regions[0]!, parse);
  if (outcome === null) return { source, refused: "dissolved" };
  if ("refused" in outcome) return { source, refused: outcome.reason };
  const d: SuggestPayloadDescriptor = outcome;
  const added = await store.addMarker(
    "doc.md",
    {
      type: "suggestion",
      baseVersionId: version,
      anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
      payload: { op: d.op, ...(d.replacement !== undefined ? { replacement: d.replacement } : {}) },
    } as never,
    principal
  );
  if (!added.ok) return { source, refused: `add: ${JSON.stringify(added.error)}` };
  version = added.value.versionId;
  const decided = await store.decideSuggestion("doc.md", added.value.marker.id, { baseVersionId: version, action: "accept" } as never, principal);
  if (!decided.ok) return { source, refused: `accept: ${decided.error.code}` };
  return { source, accepted: decided.value.content };
}

/** Inside the `n`th (0-based) empty paragraph that sits in a list item. */
function emptyItem(n: number): (doc: PMNode) => number {
  return (doc) => {
    const found: number[] = [];
    doc.descendants((node, pos, parent) => {
      if (node.type.name === "paragraph" && node.childCount === 0 && parent?.type.name === "listItem") found.push(pos + 1);
      return true;
    });
    const at = found[n];
    if (at === undefined) throw new Error(`no empty item ${n}`);
    return at;
  };
}


describe("#1532 item 2: a Suggest-mode edit in a now-editable empty list item", () => {
  const cases: Array<{ name: string; body: string; n: number; intended: string }> = [
    { name: "the list's only item", body: "Intro.\n\n-\n\nOutro.\n", n: 0, intended: "Intro.\n\n- Zed\n\nOutro.\n" },
    { name: "the last item", body: "Intro.\n\n- a\n-\n\nOutro.\n", n: 0, intended: "Intro.\n\n- a\n- Zed\n\nOutro.\n" },
    { name: "a middle item", body: "Intro.\n\n- a\n-\n- c\n\nOutro.\n", n: 0, intended: "Intro.\n\n- a\n- Zed\n- c\n\nOutro.\n" },
    { name: "an ordered item", body: "Intro.\n\n1. a\n2.\n3. c\n\nOutro.\n", n: 0, intended: "Intro.\n\n1. a\n2. Zed\n3. c\n\nOutro.\n" },
    { name: "the second of two empty items", body: "Intro.\n\n- a\n-\n-\n\nOutro.\n", n: 1, intended: "Intro.\n\n- a\n-\n- Zed\n\nOutro.\n" },
    { name: "the first of two empty items", body: "Intro.\n\n- a\n-\n-\n\nOutro.\n", n: 0, intended: "Intro.\n\n- a\n- Zed\n-\n\nOutro.\n" },
  ];
  for (const { name, body, n, intended } of cases) {
    it(`${name}: the suggestion is accepted, and the accepted bytes are exactly the edit`, async () => {
      const parse = parseMarkdownToPm(body, schema);
      expect(parse.blocks.every((b) => b.editable)).toBe(true);
      expect(await suggestAndAccept(body, emptyItem(n), "Zed")).toEqual({ source: body, accepted: intended });
    });
  }
});

/** Just after the text `text` (its first occurrence in a text node). */
function after(text: string): (doc: PMNode) => number {
  return (doc) => {
    let at = -1;
    doc.descendants((node, pos) => {
      if (at < 0 && node.isText && node.text!.includes(text)) at = pos + node.text!.indexOf(text) + text.length;
      return at < 0;
    });
    if (at < 0) throw new Error(`no ${text}`);
    return at;
  };
}

describe("#1532 verify: the allow-listed shapes through the real host accept", () => {
  // Every shape the projection lets a person edit with an empty item in it:
  // typing into the empty item, and editing the text next to it. The
  // accepted bytes are exactly the edit; nothing outside it moves.
  const cases: Array<{ body: string; typed: string; sibling: string | null; siblingEdited: string | null }> = [
    { body: "-\n", typed: "- Zed\n", sibling: null, siblingEdited: null },
    { body: "- a\n-\n", typed: "- a\n- Zed\n", sibling: "a", siblingEdited: "- aX\n-\n" },
    { body: "- a\n-\n- c\n", typed: "- a\n- Zed\n- c\n", sibling: "c", siblingEdited: "- a\n-\n- cX\n" },
    { body: "-\n\nb\n", typed: "- Zed\n\nb\n", sibling: "b", siblingEdited: "-\n\nbX\n" },
    { body: "1. a\n2.\n\nNext\n", typed: "1. a\n2. Zed\n\nNext\n", sibling: "a", siblingEdited: "1. aX\n2.\n\nNext\n" },
  ];
  for (const { body, typed, sibling, siblingEdited } of cases) {
    it(`${JSON.stringify(body)}: typing into the empty item is accepted as exactly the edit`, async () => {
      expect(parseMarkdownToPm(body, schema).blocks.every((b) => b.editable)).toBe(true);
      expect(await suggestAndAccept(body, emptyItem(0), "Zed")).toEqual({ source: body, accepted: typed });
    });
    if (sibling !== null) {
      it(`${JSON.stringify(body)}: editing ${JSON.stringify(sibling)} next to the empty item is accepted as exactly the edit`, async () => {
        expect(await suggestAndAccept(body, after(sibling), "X")).toEqual({ source: body, accepted: siblingEdited });
      });
    }
  }

  // A shape outside the allow-list stays an island: there is no empty item
  // to type into in Suggest mode, as on main.
  for (const body of ["Intro.\n\n- a\n\n  -\n\nOutro.\n", "- a\n-\nb\n", "> -\n>\n>   b\n", "-\n-  c\n"]) {
    it(`${JSON.stringify(body)}: the list stays a read-only island`, () => {
      const parse = parseMarkdownToPm(body, schema);
      expect(parse.blocks.some((b) => !b.editable)).toBe(true);
      expect(() => emptyItem(0)(parse.doc)).toThrow("no empty item 0");
    });
  }
});

describe("#1532 item 3: a Suggest-mode edit after a comment chip on its own line", () => {
  const MARKER = '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';
  const atLineEnd = (index: number) => (doc: PMNode) => {
    let pos = 0;
    for (let i = 0; i <= index; i++) pos += doc.child(i).nodeSize;
    return pos - 1;
  };

  // Today the only text in the block is the chip, which no quote may carry,
  // so the region is sent as an empty-quote insert at the chip's end and the
  // host refuses it on accept (`suggestion_orphaned`, marker-ops.ts): no
  // bytes change. Never wrong bytes; but the client should refuse it before
  // it is sent (pm-suggest-payload.ts), and this pin then moves to that
  // refusal's reason.
  for (const body of [`Para.\n\n${MARKER}\n\nMore.\n`, `Para.\n${MARKER}\nMore.\n`, `${MARKER}\n\nMore.\n`]) {
    it(`typing after the chip in ${JSON.stringify(body.replace(MARKER, "<chip>"))}: no bytes change (refused on accept)`, async () => {
      const index = body.startsWith(MARKER) ? 0 : 1;
      const parse = parseMarkdownToPm(body, schema);
      expect(parse.doc.child(index).firstChild?.type.name).toBe("markerChip");
      const outcome = await suggestAndAccept(body, atLineEnd(index), " Yes");
      expect(outcome).toEqual({ source: outcome.source, refused: "accept: suggestion_orphaned" });
    });
  }

  it("the accepted line reloads as a read-only island holding its exact bytes, never as editable text", () => {
    const body = `Para.\n\n${MARKER} Yes\n\nMore.\n`;
    const parse = parseMarkdownToPm(body, schema);
    expect(parse.blocks[1]!.editable).toBe(false);
    expect(parse.doc.child(1).type.name).toBe("opaqueBlock");
    expect(parse.doc.child(1).attrs["rawText"]).toBe(`${MARKER} Yes`);
  });
});
