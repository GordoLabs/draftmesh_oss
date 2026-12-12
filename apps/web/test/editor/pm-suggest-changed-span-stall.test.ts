// #1532 item 5: `snapshotChangedSpan` grows a repeated quote a word at a time
// until it occurs once, but growth stops at a marker envelope. When it stalls
// there with a LATER occurrence ending before the envelope's line (the next
// line start; the host accepts at the occurrence ending nearest before the
// envelope, contracts anchor.ts `pickNearestOccurrence`), the host would
// accept the suggestion at that later occurrence, editing text the author
// never touched. Such a region is refused instead; a stall that leaves only an
// earlier occurrence is still sent, since the host can never pick that one.
// The real host (BackendDocStore: addMarker → decideSuggestion accept) is the
// oracle, as in inline-u31-anchor-fuzz.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestVersionBackend } from "../../../../test/helpers/version-store-fixture";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { PROSE_MARKER_SUGGEST_REASON, snapshotRegion, type SuggestPayloadDescriptor } from "../../src/editor/pm/pm-suggest-payload";
import { blockContentRange, posAtOffset, textOffsetOf } from "./suggest-capture-driver";

const schema = buildPmSchema();
const chip = (id: string): string => `<!--@draftmesh{"type":"comment","id":"${id}","payload":{"text":"hi"}}-->`;

beforeAll(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

const principal: DocPrincipal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" };
afterEach(async () => {
});

async function freshStore(): Promise<DocStore> {
  const backend = createTestVersionBackend();
  return createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-1532-stall",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Tester", email: "p-tester@draftmesh.internal" },
  });
}

/** A store holding `body`, and its canonical bytes (the host rewrites marker envelopes on save). */
async function storeWith(body: string): Promise<{ store: DocStore; version: string; source: string }> {
  const store = await freshStore();
  const created = await store.save("doc.md", { content: body, baseVersionId: "" } as never, principal);
  if (!created.ok) throw new Error("write failed");
  const read = (await (store.read as (path: string, who: DocPrincipal) => Promise<unknown>)("doc.md", principal)) as {
    ok: boolean;
    value?: { content: string };
  };
  if (!read.ok || read.value === undefined) throw new Error("read failed");
  return { store, version: created.value.versionId, source: read.value.content };
}

/** Adds the descriptor as pm-suggest-flush sends it, accepts it, and returns the content. */
async function hostAccept(store: DocStore, version: string, d: SuggestPayloadDescriptor): Promise<string> {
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
  if (!added.ok) throw new Error(`add failed: ${JSON.stringify(added.error)}`);
  const decided = await store.decideSuggestion(
    "doc.md",
    added.value.marker.id,
    { baseVersionId: added.value.versionId, action: "accept" } as never,
    principal
  );
  if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided.error)}`);
  return decided.value.content;
}

/** Types `text` over the `nth` (0-based) occurrence of `word` in the first block's text, and snapshots the region. */
function typeOverNth(src: string, word: string, nth: number, text: string) {
  const parse = parseMarkdownToPm(src, schema);
  const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const range = blockContentRange(state0.doc, 0);
  const plain = state0.doc.textBetween(range.from, range.to, undefined, "");
  let offset = textOffsetOf(state0.doc, range.from, range.to, word);
  for (let i = 0; i < nth; i++) {
    offset = plain.indexOf(word, offset + 1);
    if (offset === -1) throw new Error(`typeOverNth: no occurrence ${nth} of ${word}`);
  }
  const from = posAtOffset(state0.doc, range.from, range.to, offset);
  const to = posAtOffset(state0.doc, range.from, range.to, offset + word.length);
  const tr = buildTypeOverTr(state0, from, to, text);
  if (tr === null) throw new Error("buildTypeOverTr returned null");
  const state = state0.apply(tr);
  const regions = scanPendingRegions(state.doc);
  expect(regions.length).toBe(1);
  return snapshotRegion(state.doc, regions[0]!, parse);
}

/** `source` with its `nth` (0-based) occurrence of `needle` replaced. */
function replaceNth(source: string, needle: string, nth: number, by: string): string {
  let at = source.indexOf(needle);
  for (let i = 0; i < nth; i++) at = source.indexOf(needle, at + 1);
  if (at === -1) throw new Error(`replaceNth: no occurrence ${nth} of ${needle}`);
  return source.slice(0, at) + by + source.slice(at + needle.length);
}

describe("#1532 item 5: a changed-span quote whose growth stalls at a marker", () => {
  // Growth of ` the ` stops at both chips; the same bytes follow later in
  // the paragraph, before the envelope the host places after it.
  it.each([
    ["a paragraph holding chips (the #1466 prose fallback)", `Start ${chip("c-1")} the ${chip("c-2")} the end\n`],
    ["a strike block (anchorsByChangedSpan)", `~~s~~ ${chip("c-1")} the ${chip("c-2")} the end\n`],
  ])("never sends a quote a later occurrence wins on accept: %s", async (_name, body) => {
    const { store, version, source } = await storeWith(body);
    const outcome = typeOverNth(source, "the", 0, "THE");
    expect(outcome).not.toBeNull();
    if (outcome !== null && !("refused" in outcome)) {
      // Whatever is sent must be accepted at the occurrence the author edited.
      expect(await hostAccept(store, version, outcome)).toBe(replaceNth(source, " the ", 0, " THE "));
    }
    expect(outcome).toEqual({ refused: true, reason: PROSE_MARKER_SUGGEST_REASON });
  });

  // Controls: a stall the host cannot mis-accept is still sent (a strike
  // block, so the region takes the changed-span path).
  it.each([
    ["only other occurrence is earlier in the block", `~~s~~ the ${chip("c-1")} the ${chip("c-2")} end\n`, 1],
    ["other occurrence is in a later block", `~~s~~ ${chip("c-1")} the ${chip("c-2")} end\n\nSo the end.\n`, 0],
  ])("still sends a stalled quote whose %s, and the host accepts it in place", async (_name, body, nth) => {
    const { store, version, source } = await storeWith(body);
    const outcome = typeOverNth(source, "the", nth, "THE");
    expect(outcome).not.toBeNull();
    expect(outcome !== null && "refused" in outcome).toBe(false);
    const d = outcome as SuggestPayloadDescriptor;
    expect(d.anchor).toBe(" the ");
    expect(await hostAccept(store, version, d)).toBe(replaceNth(source, " the ", nth, " THE "));
  });

  // The host splices a suggestion's envelope at the next line start when the
  // quote repeats on a later line of its paragraph (engine marker-ops.ts
  // `ownLineMarker`'s `quoteEndsBetween` guard), so a repeat there can never
  // win the accept: the stalled quote is sent, and accepted in place.
  it.each([
    ["a strike block", `~~s~~ ${chip("c-1")} the ${chip("c-2")} end\nso the rest.\n`],
    ["a paragraph holding chips", `Start ${chip("c-1")} the ${chip("c-2")} end\nso the rest.\n`],
    ["a paragraph holding chips, repeat two lines on", `Start ${chip("c-1")} the ${chip("c-2")} end\nmore\nso the rest.\n`],
  ])("sends a stalled quote whose only later repeat is on a later line of the paragraph: %s", async (_name, body) => {
    const { store, version, source } = await storeWith(body);
    const outcome = typeOverNth(source, "the", 0, "THE");
    expect(outcome).not.toBeNull();
    expect(outcome !== null && "refused" in outcome).toBe(false);
    const d = outcome as SuggestPayloadDescriptor;
    expect(d.anchor).toBe(" the ");
    expect(await hostAccept(store, version, d)).toBe(replaceNth(source, " the ", 0, " THE "));
  });

  // A repeat on the quote's own line still wins, wherever else it repeats.
  it.each([
    ["same line only, then a wrapped line", `Start ${chip("c-1")} the ${chip("c-2")} the end\nso on.\n`],
    ["same line and a later line", `Start ${chip("c-1")} the ${chip("c-2")} the end\nso the rest.\n`],
    ["the quote on a wrapped line", `First line.\nStart ${chip("c-1")} the ${chip("c-2")} the end\n`],
  ])("refuses a stalled quote repeated later on its own line: %s", async (_name, body) => {
    const { store, version, source } = await storeWith(body);
    const outcome = typeOverNth(source, "the", 0, "THE");
    expect(outcome).not.toBeNull();
    if (outcome !== null && !("refused" in outcome)) {
      expect(await hostAccept(store, version, outcome)).toBe(replaceNth(source, " the ", 0, " THE "));
    }
    expect(outcome).toEqual({ refused: true, reason: PROSE_MARKER_SUGGEST_REASON });
  });
});
