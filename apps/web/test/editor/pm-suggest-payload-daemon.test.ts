// Phase 2b: host round-trip coverage for pm-suggest-payload.ts. Drives the
// hosted document store (`createBackendDocStore` — the store the cloud host
// serves every document through, over a bare-repo version backend, no
// Postgres) with `save` / `addMarker` / `decideSuggestion` against descriptors
// this package's own `snapshotRegionPayload` produces, and asserts the host's
// FINAL bytes. (#1407 Wave D moved this off the deleted local daemon's fs
// store; the file name is kept because the flaky-test list names it.)
//
// This test lives under apps/web/test/editor rather than a root-level
// test/editor/*.integration.test.ts: apps/web/src uses extensionless
// relative imports (Bundler moduleResolution), which fail `tsc --noEmit`
// under the root tsconfig's NodeNext moduleResolution the moment any
// apps/web/src file is pulled in transitively (verified empirically — every
// relative import inside e.g. pm-schema.ts would need an explicit ".js"
// suffix). apps/web/tsconfig.json's Bundler resolution accepts both
// extensioned (server-side) and extensionless (web-side) imports in the same
// program.
import { afterEach, describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { createTestVersionBackend } from "../../../../test/helpers/version-store-fixture";
import type {
  AddMarkerBody,
  DecideSuggestionInput,
  DocPrincipal,
  DocStore,
  SaveDocBody,
} from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions, type PendingRegion } from "../../src/editor/pm/pm-suggest-regions";
import { snapshotRegionPayload, type SuggestPayloadDescriptor } from "../../src/editor/pm/pm-suggest-payload";
import { blockContentRange, collectTextblocks, firstChipPos, posAtOffset } from "./suggest-capture-driver";

const schema = buildPmSchema();
const OPTS = { maxDocumentBytes: 1_000_000 };
const principal: DocPrincipal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" };
const CHIP_MARKER = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';

/** One hosted workspace: a BackendDocStore over its own bare repo. */
interface TestWorkspace {
  store: DocStore;
}

afterEach(async () => {
});

async function freshWorkspace(): Promise<{ ws: TestWorkspace }> {
  const backend = createTestVersionBackend();
  const store = createBackendDocStore({
    backend,
    maxDocumentBytes: OPTS.maxDocumentBytes,
    workspaceId: "ws-pm-suggest-payload",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Tester", email: "p-tester@draftmesh.internal" },
  });
  return { ws: { store } };
}

// The three store calls this file makes, kept in the call shape the cases were
// written against (the store owns its own write gate, so `opts` is unused).
async function writeDocument(ws: TestWorkspace, path: string, body: SaveDocBody, _opts: unknown) {
  return ws.store.save(path, body, principal);
}

async function addMarker(ws: TestWorkspace, path: string, body: AddMarkerBody, _opts: unknown, who: DocPrincipal) {
  return ws.store.addMarker(path, body, who);
}

async function decideSuggestion(
  ws: TestWorkspace,
  path: string,
  markerId: string,
  input: DecideSuggestionInput,
  _opts: unknown,
  who: DocPrincipal
) {
  return ws.store.decideSuggestion(path, markerId, input, who);
}

function makeState(doc: PMNode): EditorState {
  return EditorState.create({ schema, doc, plugins: suggestCapturePlugins() });
}

function typeOver(state: EditorState, from: number, to: number, text: string): EditorState {
  const tr = buildTypeOverTr(state, from, to, text);
  if (tr === null) throw new Error("buildTypeOverTr returned null");
  return state.apply(tr);
}

function deleteRange(state: EditorState, from: number, to: number, dir: -1 | 1 = 1): EditorState {
  const tr = buildDeleteCaptureTr(state, from, to, dir);
  if (tr === null) throw new Error("buildDeleteCaptureTr returned null");
  return state.apply(tr);
}

function onlyRegion(doc: PMNode): PendingRegion {
  const regions = scanPendingRegions(doc);
  if (regions.length !== 1) throw new Error(`onlyRegion: expected exactly 1 region, got ${regions.length}`);
  return regions[0]!;
}

/**
 * Wire-shape conversion for the daemon's `AddMarkerBody.anchor`.
 * `SuggestPayloadDescriptor.spliceByteOffset` is ALREADY defined as the
 * anchor's own END (tail) — the exact convention the daemon's `nearOffset`
 * disambiguation expects (see the field's doc comment in
 * pm-suggest-payload.ts) — so it's forwarded verbatim here, no adapter
 * arithmetic.
 */
function toAnchor(descriptor: SuggestPayloadDescriptor): { quote: string; spliceByteOffset: number } {
  return { quote: descriptor.anchor, spliceByteOffset: descriptor.spliceByteOffset };
}

async function addSuggestion(
  ws: TestWorkspace,
  baseVersionId: string,
  descriptor: SuggestPayloadDescriptor
) {
  return addMarker(
    ws,
    "doc.md",
    {
      type: "suggestion",
      baseVersionId,
      anchor: toAnchor(descriptor),
      payload: {
        op: descriptor.op,
        ...(descriptor.replacement !== undefined ? { replacement: descriptor.replacement } : {}),
      },
    } as any,
    OPTS,
    principal
  );
}

describe("pm-suggest-payload daemon round-trip", () => {
  it("insert mid-block: accept splices the replacement at the caret, marker gone", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "Hello world\n";

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const range = blockContentRange(state.doc, 0);
    const pos = posAtOffset(state.doc, range.from, range.to, 5); // right after "Hello"
    state = typeOver(state, pos, pos, ", dear");
    const region = onlyRegion(state.doc);
    const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
    expect(descriptor.op).toBe("insert");
    expect(descriptor.anchor).toBe("Hello");
    expect(descriptor.blockFallback).toBe(false);

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.content).toBe("Hello, dear world\n");
  });

  describe("#1156 word-boundary-snapped insert anchors still accept at the caret", () => {
    /** Write `docBody`, type `text` at the start or end of textblock `index`, add the suggestion, accept it. */
    async function acceptTypedAt(docBody: string, index: number, edge: "start" | "end", text: string) {
      const { ws } = await freshWorkspace();
      const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
      if (!created.ok) throw new Error(`write failed: ${JSON.stringify(created.error)}`);

      const parse = parseMarkdownToPm(docBody, schema);
      let state = makeState(parse.doc);
      const tb = collectTextblocks(state.doc)[index]!;
      const pos = edge === "start" ? tb.from : tb.to;
      state = typeOver(state, pos, pos, text);
      const descriptor = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;

      const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
      if (!m1.ok) throw new Error(`add failed: ${JSON.stringify(m1.error)}`);
      const decided = await decideSuggestion(
        ws,
        "doc.md",
        m1.value.marker.id,
        { baseVersionId: m1.value.versionId, action: "accept" },
        OPTS,
        principal
      );
      if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided.error)}`);
      return { descriptor, content: decided.value.content };
    }

    it("the issue's case: snapped anchor, insertion lands at the end of item 2", async () => {
      const docBody = "1. Suggest mode is on.\n2. A suggestion shows who proposed it.\n";
      const { descriptor, content } = await acceptTypedAt(docBody, 1, "end", " Always.");
      expect(descriptor.op).toBe("insert");
      expect(descriptor.anchor).toBe("shows who proposed it.");
      expect(content).toBe("1. Suggest mode is on.\n2. A suggestion shows who proposed it. Always.\n");
    });

    it("grown-for-uniqueness anchor: accept lands at the SECOND paragraph, not the earlier look-alike", async () => {
      const docBody = "Alpha shows who proposed it.\n\nA suggestion shows who proposed it.\n";
      const { descriptor, content } = await acceptTypedAt(docBody, 1, "end", " Always.");
      expect(descriptor.anchor).toBe("suggestion shows who proposed it.");
      expect(content).toBe("Alpha shows who proposed it.\n\nA suggestion shows who proposed it. Always.\n");
    });

    it("forward variant: snapped following-window replace splices the text at the block start", async () => {
      const docBody = "Intro.\n\nThe suggestion shows who proposed it, then more.\n";
      const { descriptor, content } = await acceptTypedAt(docBody, 1, "start", "Note: ");
      expect(descriptor.op).toBe("replace");
      expect(descriptor.anchor).toBe("The suggestion shows who");
      expect(content).toBe("Intro.\n\nNote: The suggestion shows who proposed it, then more.\n");
    });

    it("forward variant, one long word: the grown whole-word anchor splices at the block start", async () => {
      const word = "Pneumonoultramicroscopicsilicovolcanoconiosis";
      const docBody = `Intro.\n\n${word} is long.\n`;
      const { descriptor, content } = await acceptTypedAt(docBody, 1, "start", "A ");
      expect(descriptor.op).toBe("replace");
      expect(descriptor.anchor).toBe(word);
      expect(content).toBe(`Intro.\n\nA ${word} is long.\n`);
    });
  });

  it("replace with duplicate-quote disambiguation: accept edits the SECOND occurrence", async () => {
    const { ws } = await freshWorkspace();
    // Each "the" sits on its own SOURCE line (soft-wrapped into one
    // paragraph) so the daemon's own-line marker placement (addMarker's
    // `ownLineMarker` — a suggestion marker must land on its own line) stays
    // adjacent to the edited occurrence's own line rather than being pushed
    // all the way to the end of a single long line, which would otherwise
    // drag `nearOffset` toward a LATER occurrence than the one actually
    // edited (a real trap this test caught while writing it).
    const docBody = "the cat.\nthe dog.\nthe bird.\n";

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const firstIdx = docBody.indexOf("the");
    const secondIdx = docBody.indexOf("the", firstIdx + 1);
    const thirdIdx = docBody.indexOf("the", secondIdx + 1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(thirdIdx).toBeGreaterThan(secondIdx);
    const range = blockContentRange(state.doc, 0);
    const from = posAtOffset(state.doc, range.from, range.to, secondIdx);
    const to = posAtOffset(state.doc, range.from, range.to, secondIdx + 3);
    state = typeOver(state, from, to, "THE");
    const region = onlyRegion(state.doc);
    const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
    expect(descriptor.op).toBe("replace");
    // #1511: a later `the` in the block could win the accept, so the quote is
    // widened left past it (conservatively: the own-line placement above
    // would have kept this one), its tail still the edited occurrence's.
    expect(descriptor.anchor).toBe("cat.\nthe");
    expect(descriptor.replacement).toBe("cat.\nTHE");
    expect(descriptor.spliceByteOffset).toBe(secondIdx + 3); // TAIL of the chosen "the" occurrence

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.content).toBe("the cat.\nTHE dog.\nthe bird.\n");
  });

  it("#1511 verify: a word a later list item repeats is placed in its item and accepted there", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "- x\n- the\n- the\n";
    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    if (!created.ok) throw new Error(`write failed: ${JSON.stringify(created.error)}`);

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const tb = collectTextblocks(state.doc)[1]!;
    state = typeOver(state, tb.from, tb.to, "THE");
    const descriptor = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    expect(descriptor.anchor).toBe("the");

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    if (!m1.ok) throw new Error(`add failed: ${JSON.stringify(m1.error)}`);
    // The envelope sits on its own indented line inside item 2: the list stays
    // one list of three items while the suggestion is pending.
    const read = await ws.store.read("doc.md");
    if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
    const pending = read.value.content;
    expect(pending.startsWith("- x\n- the\n  <!--")).toBe(true);
    expect(pending.endsWith("-->\n- the\n")).toBe(true);

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided.error)}`);
    expect(decided.value.content).toBe("- x\n- THE\n- the\n");
  });

  it.each([
    ["the end of item 2", "end", " end", "- x\n- the end\n- the\n"],
    ["the start of item 2's text", "start", "new ", "- x\n- new the\n- the\n"],
  ] as const)("#1511 verify: an insert at %s is placed in its item and accepted there", async (_name, edge, text, accepted) => {
    const { ws } = await freshWorkspace();
    const docBody = "- x\n- the\n- the\n";
    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    if (!created.ok) throw new Error(`write failed: ${JSON.stringify(created.error)}`);

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const tb = collectTextblocks(state.doc)[1]!;
    const pos = edge === "start" ? tb.from : tb.to;
    state = typeOver(state, pos, pos, text);
    const descriptor = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    if (!m1.ok) throw new Error(`add failed: ${JSON.stringify(m1.error)}`);
    const read = await ws.store.read("doc.md");
    if (!read.ok || read.value.encoding !== "text") throw new Error("read failed");
    expect(read.value.content.startsWith("- x\n- the\n  <!--")).toBe(true);
    expect(read.value.content.endsWith("-->\n- the\n")).toBe(true);

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided.error)}`);
    expect(decided.value.content).toBe(accepted);
  });

  it("block-fallback replace: accept applies the whole-block replacement", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "**bold** word.\n";

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const range = blockContentRange(state.doc, 0);
    const from = posAtOffset(state.doc, range.from, range.to, 0);
    const to = posAtOffset(state.doc, range.from, range.to, 6); // "bold w"
    state = typeOver(state, from, to, "BOLD W");
    const region = onlyRegion(state.doc);
    const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
    expect(descriptor.blockFallback).toBe(true);
    expect(descriptor.anchor).toBe("**bold** word.");
    expect(descriptor.replacement).toBe("BOLD Word.");

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.content).toBe("BOLD Word.\n");
  });

  it("delete op: accept removes the anchored text", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "The quick brown fox jumps.\n";

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const brownFoxIdx = docBody.indexOf("brown fox ");
    const range = blockContentRange(state.doc, 0);
    const from = posAtOffset(state.doc, range.from, range.to, brownFoxIdx);
    const to = posAtOffset(state.doc, range.from, range.to, brownFoxIdx + "brown fox ".length);
    state = deleteRange(state, from, to);
    const region = onlyRegion(state.doc);
    const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
    expect(descriptor.op).toBe("delete");
    expect(descriptor.anchor).toBe("brown fox ");

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.content).toBe("The quick jumps.\n");
  });

  it("#630: insert at a later list item's own start lands after its marker", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "- alpha\n- beta\n";

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const beta = collectTextblocks(state.doc)[1]!;
    state = typeOver(state, beta.from, beta.from, "New ");
    const descriptor = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse)!;
    // #1511 verify: anchored on the item's own text (the following window),
    // never reaching back past its marker into the item before.
    expect(descriptor.op).toBe("replace");
    expect(descriptor.anchor).toBe("beta");

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.content).toBe("- alpha\n- New beta\n");
  });

  // --- Empty PRECEDING-window inserts: following-window replace, full accept ----
  //
  // An insert positioned at a block's own start (or right after a marker
  // that occupies the whole preceding window) used to produce a plain
  // `insert`/`anchor:""` descriptor — permanently un-acceptable, since the
  // daemon's `decideSuggestion` unconditionally orphans an accept whose
  // stored anchor is "". `snapshotRegionPayload` now falls back to the
  // FOLLOWING window in that case and emits `replace` instead (see
  // pm-suggest-payload.ts's insert branch), so these two cases now round-trip
  // to a FULL ACCEPT with final bytes = "source with the typed text spliced
  // at the caret point" — the original story AC intent.
  describe("empty PRECEDING-window insert (block start / doc start) — following-window replace, full accept", () => {
    it("insert at a (non-first) block's own start", async () => {
      const { ws } = await freshWorkspace();
      const docBody = "First paragraph.\n\nSecond paragraph.\n";

      const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const parse = parseMarkdownToPm(docBody, schema);
      let state = makeState(parse.doc);
      const range = blockContentRange(state.doc, 1);
      const pos = posAtOffset(state.doc, range.from, range.to, 0);
      state = typeOver(state, pos, pos, "Note: ");
      const region = onlyRegion(state.doc);
      const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
      expect(descriptor.op).toBe("replace");
      expect(descriptor.anchor).toBe("Second paragraph.");
      expect(descriptor.replacement).toBe("Note: Second paragraph.");

      const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
      expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
      if (!m1.ok) return;

      const decided = await decideSuggestion(
        ws,
        "doc.md",
        m1.value.marker.id,
        { baseVersionId: m1.value.versionId, action: "accept" },
        OPTS,
        principal
      );
      expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
      if (!decided.ok) return;
      expect(decided.value.content).toBe("First paragraph.\n\nNote: Second paragraph.\n");
    });

    it("insert at doc start", async () => {
      const { ws } = await freshWorkspace();
      const docBody = "Hello world\n";

      const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const parse = parseMarkdownToPm(docBody, schema);
      let state = makeState(parse.doc);
      const range = blockContentRange(state.doc, 0);
      const pos = posAtOffset(state.doc, range.from, range.to, 0);
      state = typeOver(state, pos, pos, "Note: ");
      const region = onlyRegion(state.doc);
      const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
      expect(descriptor.op).toBe("replace");
      expect(descriptor.anchor).toBe("Hello world");
      expect(descriptor.replacement).toBe("Note: Hello world");

      const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
      expect(m1.ok).toBe(true);
      if (!m1.ok) return;

      const decided = await decideSuggestion(
        ws,
        "doc.md",
        m1.value.marker.id,
        { baseVersionId: m1.value.versionId, action: "accept" },
        OPTS,
        principal
      );
      expect(decided.ok, `accept failed: ${JSON.stringify(decided.ok ? "" : decided.error)}`).toBe(true);
      if (!decided.ok) return;
      expect(decided.value.content).toBe("Note: Hello world\n");
    });
  });

  // --- KNOWN LIMITATION: the true last-resort (anchor:"") corner is still
  // orphaned on accept ---------------------------------------------------
  //
  // When the marker itself is the block's ENTIRE content, neither the
  // preceding NOR the following window has any text — `snapshotRegionPayload`
  // keeps the plain `insert`/`anchor:""` shape as a last resort (see its doc
  // comment). The daemon's `decideSuggestion` (apps/daemon/src/docs/markers.ts)
  // unconditionally orphans an accept whose stored anchor is empty:
  //   const quote = target.anchor ?? "";
  //   if (quote === "") { ...; return { ok:false, error:{code:"suggestion_orphaned"} }; }
  // This is a narrow, acknowledged v1 gap (confirmed here against the real
  // daemon; apps/daemon/src is read-only reference for this task) — fixing
  // it would require a daemon change, out of scope.
  it("insert immediately after a standalone marker that fills the WHOLE block — last-resort anchor:'', always orphaned on accept", async () => {
    const { ws } = await freshWorkspace();
    const docBody = `${CHIP_MARKER}\n\nSecond paragraph.\n`;

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const parse = parseMarkdownToPm(docBody, schema);
    expect(parse.blocks[0]!.editable).toBe(true); // standalone marker block, converted (not opaque)
    let state = makeState(parse.doc);
    const range = blockContentRange(state.doc, 0);
    const chipPos = firstChipPos(state.doc, range.from, range.to);
    const pos = chipPos + 1;
    state = typeOver(state, pos, pos, "!");
    const region = onlyRegion(state.doc);
    const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
    expect(descriptor.op).toBe("insert");
    expect(descriptor.anchor).toBe("");

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    expect(m1.value.marker.anchor).toBeUndefined();

    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.error.code).toBe("suggestion_orphaned");
  });

  // --- Phase 2b flush pipeline: orphan-degradation round trip -------------
  //
  // The client's suggest-flush controller (pm-suggest-flush.ts) snapshots a
  // descriptor BEFORE the POST — a concurrent writer can mutate the document
  // between that snapshot and the actual `addMarker` call landing. The
  // controller's own contract is "worst concurrency outcome = a visible
  // orphaned card, never silent loss" — this proves that against the REAL
  // daemon: the anchor text is gone by the time `addMarker` runs, so the
  // marker lands `orphaned: true` (a clamped fallback offset, per addMarker's
  // own re-anchor step) rather than being silently dropped or misplaced, AND
  // the typed proposal itself (the stored payload's `replacement`) survives
  // verbatim on the resulting card.
  it("orphan-degradation: a concurrent write removing the anchor still lands the marker, orphaned, with the typed proposal preserved verbatim", async () => {
    const { ws } = await freshWorkspace();
    const docBody = "The quick brown fox jumps.\n";

    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Client-side capture edit + snapshot descriptor, computed against the
    // ORIGINAL content — mirrors pm-suggest-flush.ts's handleFlush snapshotting
    // synchronously, before the POST actually lands.
    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const range = blockContentRange(state.doc, 0);
    const from = posAtOffset(state.doc, range.from, range.to, docBody.indexOf("brown fox"));
    const to = posAtOffset(state.doc, range.from, range.to, docBody.indexOf("brown fox") + "brown fox".length);
    state = typeOver(state, from, to, "red hen");
    const region = onlyRegion(state.doc);
    const descriptor = snapshotRegionPayload(state.doc, region, parse)!;
    expect(descriptor.op).toBe("replace");
    expect(descriptor.anchor).toBe("brown fox");
    expect(descriptor.replacement).toBe("red hen");

    // The concurrent writer: the anchored prose ("brown fox") is gone from
    // disk by the time the client's POST reaches the daemon.
    const concurrentWrite = await writeDocument(
      ws,
      "doc.md",
      { content: "The quick jumps.\n", baseVersionId: created.value.versionId },
      OPTS
    );
    expect(concurrentWrite.ok).toBe(true);
    if (!concurrentWrite.ok) return;

    // The client reloads latest (picking up the concurrent writer's
    // versionId as its new base) but still submits its STALE descriptor —
    // exactly the scenario a retained-queue entry produces after a doc wipe.
    const m1 = await addSuggestion(ws, concurrentWrite.value.versionId, descriptor);
    expect(m1.ok, `add failed: ${JSON.stringify(m1.ok ? "" : m1.error)}`).toBe(true);
    if (!m1.ok) return;

    expect(m1.value.marker.orphaned).toBe(true);
    expect(m1.value.marker.payload).toMatchObject({ op: "replace", replacement: "red hen" });
  });
});

// ---------------------------------------------------------------------------
// #1172 Unit 5 (invariant 11): a type-over in an editable table cell, whichever
// table-safe quote it took, is accepted by the real daemon into exactly its
// cell — the row's padding and every other row byte-identical.
// ---------------------------------------------------------------------------

describe("#1172 Unit 5: a table-cell type-over round-trips into exactly its cell", () => {
  const TABLE_DOC = [
    "# Requirements",
    "",
    "Yes, prose says Yes too.",
    "",
    "| ID | Requirement | Status |",
    "| --- | --- | --- |",
    "| R1 | Export keeps the record | Yes |",
    "| R2 | Guest links expire | No |",
    "| R3 | Tables can be redlined | Yes |",
    "",
    "After.",
    "",
  ].join("\n");

  /** The content range of cell (row, column) of the first table node in `doc` (row 0 = header). */
  function cellRange(doc: PMNode, row: number, column: number): { from: number; to: number } {
    let found: { from: number; to: number } | null = null;
    doc.descendants((node, pos) => {
      if (found !== null) return false;
      if (node.type.name !== "table") return true;
      let at = pos + 1;
      for (let r = 0; r < row; r++) at += node.child(r).nodeSize;
      at += 1;
      for (let c = 0; c < column; c++) at += node.child(row).child(c).nodeSize;
      found = { from: at + 1, to: at + 1 + node.child(row).child(column).content.size };
      return false;
    });
    if (found === null) throw new Error("no table");
    return found;
  }

  async function acceptCellTypeover(
    docBody: string,
    cell: { row: number; column: number },
    offset: number,
    length: number,
    text: string
  ) {
    const { ws } = await freshWorkspace();
    const created = await writeDocument(ws, "doc.md", { content: docBody, baseVersionId: "" }, OPTS);
    if (!created.ok) throw new Error(`write failed: ${JSON.stringify(created.error)}`);

    const parse = parseMarkdownToPm(docBody, schema);
    let state = makeState(parse.doc);
    const range = cellRange(state.doc, cell.row, cell.column);
    const from = posAtOffset(state.doc, range.from, range.to, offset);
    const to = posAtOffset(state.doc, range.from, range.to, offset + length);
    state = typeOver(state, from, to, text);
    const descriptor = snapshotRegionPayload(state.doc, onlyRegion(state.doc), parse);
    if (descriptor === null) throw new Error("the type-over was refused");

    const m1 = await addSuggestion(ws, created.value.versionId, descriptor);
    if (!m1.ok) throw new Error(`add failed: ${JSON.stringify(m1.error)}`);
    expect(m1.value.marker.orphaned).not.toBe(true);
    const decided = await decideSuggestion(
      ws,
      "doc.md",
      m1.value.marker.id,
      { baseVersionId: m1.value.versionId, action: "accept" },
      OPTS,
      principal
    );
    if (!decided.ok) throw new Error(`accept failed: ${JSON.stringify(decided.error)}`);
    return { descriptor, content: decided.value.content };
  }

  it("the typed-over text (unique in the table) is accepted into its cell", async () => {
    const { descriptor, content } = await acceptCellTypeover(
      TABLE_DOC,
      { row: 2, column: 1 },
      "Guest links ".length,
      "expire".length,
      "lapse"
    );
    expect(descriptor.tableRule).toBe("selection");
    expect(content).toBe(TABLE_DOC.replace("| R2 | Guest links expire | No |", "| R2 | Guest links lapse | No |"));
  });

  it("a repeated value widens to the row, and accept changes only that cell (never the first copy, never the prose)", async () => {
    const { descriptor, content } = await acceptCellTypeover(TABLE_DOC, { row: 3, column: 2 }, 0, "Yes".length, "Partly");
    expect(descriptor.tableRule).toBe("row");
    expect(content).toBe(TABLE_DOC.replace("| R3 | Tables can be redlined | Yes |", "| R3 | Tables can be redlined | Partly |"));
  });

  it("a pure insert at the end of a cell is accepted as that cell's new content", async () => {
    const cell = "Export keeps the record";
    const { descriptor, content } = await acceptCellTypeover(TABLE_DOC, { row: 1, column: 1 }, cell.length, 0, " forever");
    expect(descriptor.tableRule).toBe("cell");
    expect(content).toBe(TABLE_DOC.replace(cell, "Export keeps the record forever"));
  });

  it("a typed pipe lands as `\\|`, so the accepted row still has three cells", async () => {
    const { content } = await acceptCellTypeover(TABLE_DOC, { row: 2, column: 2 }, 0, "No".length, "No | maybe");
    expect(content).toBe(TABLE_DOC.replace("| R2 | Guest links expire | No |", "| R2 | Guest links expire | No \\| maybe |"));
  });
});
