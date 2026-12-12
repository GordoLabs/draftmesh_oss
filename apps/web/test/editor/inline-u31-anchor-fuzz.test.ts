// #1456 final narrow re-verify: a differential fuzz of the minimal-changed-span
// anchor (pm-suggest-min-span.ts / snapshotChangedSpan) against the real host
// (BackendDocStore: addMarker → decideSuggestion accept).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { findCommentRegions } from "@draftmesh/contracts";
import { createTestVersionBackend } from "../../../../test/helpers/version-store-fixture";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Nodes } from "mdast";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import {
  anchorsByChangedSpan,
  PROSE_MARKER_SUGGEST_REASON,
  snapshotRegion,
  snapshotRegionPayload,
  type SuggestPayloadDescriptor,
} from "../../src/editor/pm/pm-suggest-payload";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { mulberry32 } from "./suggest-capture-driver";

const schema = buildPmSchema();

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

class Rng {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = mulberry32(seed);
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }
}

// -- Host -------------------------------------------------------------------------

const principal: DocPrincipal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" };

async function freshStore(): Promise<DocStore> {
  const backend = createTestVersionBackend();
  return createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-u31-rv3",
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

async function storeWith(body: string): Promise<{ store: DocStore; version: string; source: string }> {
  const store = await freshStore();
  const created = await store.save("doc.md", { content: body, baseVersionId: "" } as never, principal);
  if (!created.ok) throw new Error("write failed");
  return { store, version: created.value.versionId, source: await readContent(store) };
}

/** The wire body pm-suggest-flush sends (POST …/markers, type "suggestion"). */
async function addSuggestions(store: DocStore, version: string, descriptors: readonly SuggestPayloadDescriptor[]) {
  const ids: string[] = [];
  for (const d of descriptors) {
    const m = await store.addMarker(
      "doc.md",
      {
        type: "suggestion",
        baseVersionId: version,
        anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
        payload: { op: d.op, ...(d.replacement !== undefined ? { replacement: d.replacement } : {}) },
      } as never,
      principal
    );
    if (!m.ok) throw new Error(`add failed: ${JSON.stringify(m.error)}`);
    version = m.value.versionId;
    ids.push(m.value.marker.id);
  }
  return { version, ids };
}

async function acceptInOrder(store: DocStore, version: string, ids: readonly string[]) {
  const errors: string[] = [];
  const accepted: boolean[] = [];
  let content = await readContent(store);
  for (const id of ids) {
    const decided = await store.decideSuggestion("doc.md", id, { baseVersionId: version, action: "accept" } as never, principal);
    accepted.push(decided.ok);
    if (!decided.ok) {
      errors.push(decided.error.code);
      continue;
    }
    version = decided.value.versionId;
    content = decided.value.content;
  }
  return { content, errors, accepted };
}

// -- Meaning ------------------------------------------------------------------------

function acceptAll(doc: PMNode): PMNode {
  const del = schema.marks["suggestDel"]!;
  const ins = schema.marks["suggestIns"]!;
  const spans: Array<{ from: number; to: number }> = [];
  doc.descendants((node, pos) => {
    if (node.isText && del.isInSet(node.marks)) spans.push({ from: pos, to: pos + node.nodeSize });
    return true;
  });
  const tr = new Transform(doc);
  for (const span of spans.sort((a, b) => b.from - a.from)) tr.delete(span.from, span.to);
  tr.removeMark(0, tr.doc.content.size, ins);
  return tr.doc;
}

const ATTENTION = new Set(["bold", "italic", "strike"]);
const SUGGEST = new Set(["suggestIns", "suggestDel"]);

function markKey(marks: readonly Mark[], whitespace: boolean): string {
  return marks
    .filter((m) => !SUGGEST.has(m.type.name) && !(whitespace && ATTENTION.has(m.type.name)))
    .map((m) => (m.type.name === "link" ? `link(${String(m.attrs["href"])}|${String(m.attrs["title"] ?? "")})` : m.type.name))
    .sort()
    .join("+");
}

/** Blocks, marks and text (form attributes ignored; atoms by raw bytes). */
function sig(node: PMNode): string {
  if (node.isTextblock) {
    let out = "";
    let key: string | null = null;
    node.forEach((child) => {
      if (child.isText) {
        for (const ch of child.text ?? "") {
          const k = markKey(child.marks, /\s/.test(ch));
          if (k !== key) {
            out += `⟦${k}⟧`;
            key = k;
          }
          out += ch;
        }
      } else {
        key = null;
        const raw = child.attrs["rawText"] ?? child.attrs["src"] ?? "";
        out += `⟪${child.type.name}:${String(raw)}⟫`;
      }
    });
    const norm = out
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .replace(/^(⟦[^⟧]*⟧)?[ \t]+/, "$1")
      .replace(/[ \t]+$/, "")
      .replace(/⟦[^⟧]*⟧(?=⟦|⟪|$)/g, "");
    return `${node.type.name}(${norm})`;
  }
  if (node.isLeaf) return `${node.type.name}`;
  const parts: string[] = [];
  node.forEach((child) => parts.push(sig(child)));
  return `${node.type.name}[${parts.join(",")}]`;
}

// -- Independent source-token scan (property 3) ---------------------------------------

/** Ranges of the whole document no quote edge may fall strictly inside, from its own mdast parse. */
function forbiddenRanges(source: string): Array<{ start: number; end: number; what: string }> {
  const out: Array<{ start: number; end: number; what: string }> = [];
  const root = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const walk = (node: Nodes): void => {
    const s = node.position?.start.offset;
    const e = node.position?.end.offset;
    if (s !== undefined && e !== undefined) {
      if (node.type === "inlineCode") out.push({ start: s, end: e, what: "code span" });
      if (node.type === "html" && !/^\s*<!--/.test(node.value)) out.push({ start: s, end: e, what: "htmlInline" });
      if (node.type === "image") out.push({ start: s, end: e, what: "image" });
      if (node.type === "link") {
        const first = node.children[0]?.position?.start.offset;
        const last = node.children[node.children.length - 1]?.position?.end.offset;
        if (source.charAt(s) === "<" || first === s) out.push({ start: s, end: e, what: "autolink" });
        else if (last !== undefined && last < e) out.push({ start: last, end: e, what: "link destination" });
      }
      if (node.type === "text") {
        const raw = source.slice(s, e);
        for (const m of raw.matchAll(/\\[!-/:-@[-`{-~]/g)) out.push({ start: s + m.index!, end: s + m.index! + 2, what: "escape" });
        for (const m of raw.matchAll(/&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g)) {
          out.push({ start: s + m.index!, end: s + m.index! + m[0].length, what: "character reference" });
        }
      }
    }
    if ("children" in node) for (const c of node.children as Nodes[]) walk(c);
  };
  walk(root as Nodes);
  return out;
}

// -- Generators -----------------------------------------------------------------------

const WORDS = ["alpha", "beta", "gamma", "delta", "notes", "agent", "review", "draft"];
const words = (rng: Rng, n: number): string => Array.from({ length: n }, () => rng.pick(WORDS)).join(" ");

function construct(rng: Rng, n: number): string {
  return rng.pick([
    () => `~~${words(rng, rng.int(1, 2))}~~`,
    () => `~${words(rng, 1)}~`,
    () => `https://ex.test/p${n}`,
    () => `<https://ex.test/a${n}>`,
    () => `<kbd>${words(rng, 1)}</kbd>`,
    () => `<sup>${n}</sup>`,
    () => `\` ${words(rng, 1)} \``,
    () => `\`\`a\`b\`\``,
    () => `\`\` ${words(rng, 1)} \`\``,
    () => `&amp;`,
    () => `&#x41;b`,
    () => `&copy;`,
    () => `\\*lit\\*`,
    () => `a\\_b`,
    () => `**${words(rng, 1)}**`,
    () => `*${words(rng, 1)}*`,
    () => `_${words(rng, 2)}_`,
    () => `[${words(rng, 1)}](http://e.test/${n} "title ${n}")`,
    () => `![pic](http://e.test/i${n}.png "t")`,
    () => `<!--@draftmesh{"type":"comment","id":"c-${n}-${rng.int(0, 99999)}","payload":{"text":"hi"}}-->`,
  ])();
}

function line(rng: Rng, n: number, constructs: number): string {
  const parts: string[] = [];
  for (let i = rng.int(4, 9); i > 0; i--) parts.push(words(rng, 1));
  for (let i = 0; i < constructs; i++) parts.splice(rng.int(1, parts.length - 1), 0, construct(rng, n * 10 + i));
  return parts.join(" ");
}

function genBlock(rng: Rng, n: number): string {
  switch (rng.int(0, 3)) {
    case 0:
      return `## ${line(rng, n, rng.int(1, 3))}`;
    case 1: {
      const items = rng.int(2, 4);
      return Array.from({ length: items }, (_, i) => `- ${line(rng, n * 7 + i, rng.int(0, 2))}`).join("\n");
    }
    case 2:
      return `> ${line(rng, n, rng.int(1, 2))}\n> ${line(rng, n + 500, rng.int(0, 2))}`;
    default:
      return line(rng, n, rng.int(1, 4));
  }
}

function textblocksOf(doc: PMNode, index: number): Array<{ from: number; to: number; node: PMNode }> {
  let start = 0;
  for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
  const out: Array<{ from: number; to: number; node: PMNode }> = [];
  doc.nodesBetween(start, start + doc.child(index).nodeSize, (node, pos) => {
    if (node.isTextblock) {
      out.push({ from: pos + 1, to: pos + node.nodeSize - 1, node });
      return false;
    }
    return true;
  });
  return out;
}

/** Inline positions of block `index`: every text offset, and both edges of every inline atom / mark boundary. */
function inlinePositions(doc: PMNode, index: number): { all: number[]; atoms: Array<{ from: number; to: number }> } {
  const all: number[] = [];
  const atoms: Array<{ from: number; to: number }> = [];
  for (const tb of textblocksOf(doc, index)) {
    tb.node.forEach((child, offset) => {
      const pos = tb.from + offset;
      if (child.isText) for (let k = 0; k <= child.nodeSize; k++) all.push(pos + k);
      else {
        all.push(pos, pos + child.nodeSize);
        atoms.push({ from: pos, to: pos + child.nodeSize });
      }
    });
  }
  return { all: [...new Set(all)].sort((a, b) => a - b), atoms };
}

type Op = { kind: "insert"; at: number; text: string } | { kind: "delete" | "replace"; from: number; to: number; text: string };

/** Single-region typed text: delimiters and token openers too (property 1 holds for any one suggestion). */
const TYPED = [" new", "Z", "word ", "&", "x y", "*", "`", "~", "<b>", "[", "\\", "_"];

function genOp(rng: Rng, doc: PMNode, index: number): { op: Op; shape: string } | null {
  const { all, atoms } = inlinePositions(doc, index);
  if (all.length < 2) return null;
  const tbs = textblocksOf(doc, index);
  const text = rng.pick(TYPED);
  const shape = rng.pick(["insert", "insert", "edge", "range", "range", "atom", "start", "end", "across"] as const);
  switch (shape) {
    case "insert":
      return { op: { kind: "insert", at: rng.pick(all), text }, shape };
    case "edge": {
      if (atoms.length === 0) return null;
      const a = rng.pick(atoms);
      return { op: { kind: "insert", at: rng.pick([a.from, a.to]), text }, shape };
    }
    case "start":
      return { op: { kind: "insert", at: tbs[0]!.from, text }, shape };
    case "end":
      return { op: { kind: "insert", at: tbs[tbs.length - 1]!.to, text }, shape };
    case "atom": {
      if (atoms.length === 0) return null;
      const a = rng.pick(atoms);
      return { op: { kind: rng.pick(["delete", "replace"] as const), from: a.from, to: a.to, text }, shape };
    }
    case "across": {
      if (tbs.length < 2) return null;
      const k = rng.int(0, tbs.length - 2);
      const from = rng.int(tbs[k]!.from, tbs[k]!.to);
      const to = rng.int(tbs[k + 1]!.from, tbs[k + 1]!.to);
      return { op: { kind: "replace", from, to, text }, shape };
    }
    default: {
      const i = rng.int(0, all.length - 2);
      const j = Math.min(all.length - 1, i + rng.int(1, 8));
      const kind = rng.pick(["delete", "replace"] as const);
      return { op: { kind, from: all[i]!, to: all[j]!, text: kind === "delete" ? "" : text }, shape };
    }
  }
}

function applyOp(state: EditorState, op: Op): EditorState | null {
  try {
    const tr =
      op.kind === "insert"
        ? buildTypeOverTr(state, op.at, op.at, op.text)
        : op.kind === "delete"
          ? buildDeleteCaptureTr(state, op.from, op.to, 1)
          : buildTypeOverTr(state, op.from, op.to, op.text);
    return tr === null ? null : state.apply(tr);
  } catch {
    return null;
  }
}

const range = (d: SuggestPayloadDescriptor) => ({ start: d.spliceByteOffset - d.anchor.length, end: d.spliceByteOffset });

const touch = (x: SuggestPayloadDescriptor, y: SuggestPayloadDescriptor): boolean => {
  const a = range(x);
  const b = range(y);
  return a.end >= b.start && b.end >= a.start;
};

/** `source` with exactly the `accepted` descriptors applied (each against the original bytes); null when two overlap. */
function applySubset(source: string, ds: readonly SuggestPayloadDescriptor[]): string | null {
  const sorted = [...ds].sort((x, y) => range(y).start - range(x).start);
  for (let i = 0; i + 1 < sorted.length; i++) if (range(sorted[i + 1]!).end > range(sorted[i]!).start) return null;
  let out = source;
  for (const d of sorted) {
    const r = range(d);
    const mid = d.op === "delete" ? "" : d.op === "insert" ? d.anchor + (d.replacement ?? "") : (d.replacement ?? "");
    out = out.slice(0, r.start) + mid + out.slice(r.end);
  }
  return out;
}

/** Host content with every still-open suggestion envelope line removed. */
const withoutOpenSuggestions = (content: string): string =>
  content.replace(/\n[ \t]*<!-- @draftmesh\{"type":"suggestion"[^\n]*-->(?=\n)/g, "");

/**
 * Pre-existing (identical at the tip, where every region of a triggered block
 * was the whole-block quote, and for a plain list on main): when quotes touch,
 * or one crosses a list-item line that another envelope lands on, a later
 * accept may orphan. Tolerated only when every refusal is
 * `suggestion_orphaned` AND the bytes equal exactly the accepted subset
 * applied — never wrong bytes.
 */
function orphanOnly(source: string, ds: readonly SuggestPayloadDescriptor[], order: readonly number[], result: { content: string; errors: string[]; accepted: boolean[] }): boolean {
  if (!result.errors.every((e) => e === "suggestion_orphaned")) return false;
  const crossItem = ds.some((d) => d.anchor.includes("\n"));
  const touching = ds.some((x, i) => ds.some((y, j) => i < j && touch(x, y)));
  if (!crossItem && !touching) return false;
  const landed = order.filter((_, k) => result.accepted[k]).map((i) => ds[i]!);
  const expected = applySubset(source, landed);
  if (expected === null) return false;
  return sig(parseMarkdownToPm(withoutOpenSuggestions(result.content), schema).doc) === sig(parseMarkdownToPm(expected, schema).doc);
}

// -- The fuzz -----------------------------------------------------------------------

describe("#1456 re-verify 3: minimal-changed-span differential fuzz", () => {
  afterEach(async () => {
  });

  const tally = { singles: 0, multiRegion: 0, reprojected: 0, triggered: 0, plain: 0, nullOrRefused: 0, pairs: 0, pairsTouching: 0, firstOnlyOrphan: 0, orphanOnly: 0, editSaveReload: 0, byShape: {} as Record<string, number> };
  const failures: string[] = [];
  const refusals: string[] = [];
  const SEEDS = 150;

  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}`, async () => {
      const rng = new Rng(seed * 7919 + 13);
      const body = `Intro para.\n\n${genBlock(rng, seed)}\n\nOutro para.\n`;
      const base = await storeWith(body);
      const parse: ParseResult = parseMarkdownToPm(base.source, schema);
      const index = 1;
      const block = parse.blocks[index];
      if (block === undefined || !block.editable || parse.doc.childCount !== 3) return;
      const top = parse.doc.child(index);
      const reprojected = block.reprojected === true;
      const triggered = reprojected || anchorsByChangedSpan(top);
      const comments = findCommentRegions(base.source);
      const forbidden = forbiddenRanges(base.source);
      const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });

      for (let k = 0; k < 8; k++) {
        const gen = genOp(rng, parse.doc, index);
        if (gen === null) continue;
        const state = applyOp(state0, gen.op);
        if (state === null) continue;
        const regions = scanPendingRegions(state.doc);
        if (regions.length === 0) continue;
        // Every region against the ONE parse, as pm-suggest-flush does.
        const outcomes = regions.map((reg) => snapshotRegion(state.doc, reg, parse));
        const label = `seed ${seed} ${gen.shape} ${JSON.stringify(gen.op)} trig=${triggered} rep=${reprojected}\n  slice ${JSON.stringify(base.source.slice(block.from, block.to))}\n  payload ${JSON.stringify(outcomes)}`;
        if (outcomes.some((o) => o === null || "refused" in o)) {
          tally.nullOrRefused++;
          refusals.push(label);
          continue;
        }
        const ds = outcomes as SuggestPayloadDescriptor[];
        if (!triggered) {
          tally.plain++;
          continue; // (6) is pm-suggest-payload.test.ts staying green; the plain path is unchanged by the diff
        }
        tally.singles++;
        tally.triggered++;
        if (reprojected) tally.reprojected++;
        if (ds.length > 1) tally.multiRegion++;
        tally.byShape[gen.shape] = (tally.byShape[gen.shape] ?? 0) + 1;
        for (const d of ds) {
          const r = range(d);
          // (2)
          if (base.source.slice(r.start, r.end) !== d.anchor) failures.push(`(2) anchor misplaced: ${label}`);
          if (comments.some((c) => c.start < r.end && c.end > r.start)) failures.push(`(2) anchor holds an envelope: ${label}`);
          // (3)
          for (const edge of [r.start, r.end]) {
            const inside = forbidden.find((f) => f.start < edge && edge < f.end);
            if (inside !== undefined) failures.push(`(3) quote edge ${edge} inside a ${inside.what}: ${label}`);
          }
        }
        // (1)
        const { store, version } = await storeWith(base.source);
        let added: { version: string; ids: string[] };
        try {
          added = await addSuggestions(store, version, ds);
        } catch (err) {
          failures.push(`(1) host refused: ${String(err)} ${label}`);
          continue;
        }
        const accepted = await acceptInOrder(store, added.version, added.ids);
        const shown = acceptAll(state.doc);
        const got = parseMarkdownToPm(accepted.content, schema).doc;
        if (accepted.errors.length > 0 && ds.length > 1 && orphanOnly(base.source, ds, ds.map((_, i) => i), accepted)) {
          tally.orphanOnly++;
          continue;
        }
        // Pre-existing: the accepted bytes ARE the Edit save's bytes, and those
        // reload differently (e.g. an emptied first list item reloads the list
        // as an island) — identical for a plain block on main.
        if (accepted.errors.length === 0 && sig(got) !== sig(shown) && accepted.content === serializeDocument(parse, shown)) {
          tally.editSaveReload++;
          continue;
        }
        if (accepted.errors.length > 0 || sig(got) !== sig(shown)) {
          failures.push(`(1) accept: ${JSON.stringify(accepted.errors)} got ${JSON.stringify(accepted.content)} want-sig ${sig(shown)} got-sig ${sig(got)} ${label}`);
        }
      }

      // (4): two regions in different textblocks (or far apart), both orders.
      if (!triggered) return;
      const tbs = textblocksOf(parse.doc, index);
      for (let k = 0; k < 3; k++) {
        let a: Op;
        let b: Op;
        if (tbs.length >= 2) {
          const i = rng.int(0, tbs.length - 2);
          const j = rng.int(i + 1, tbs.length - 1);
          a = { kind: "insert", at: rng.int(tbs[i]!.from, tbs[i]!.to), text: rng.pick([" new", "Z", "word "]) };
          b = { kind: "insert", at: rng.int(tbs[j]!.from, tbs[j]!.to), text: rng.pick([" new", "Z", "word "]) };
        } else {
          const { all } = inlinePositions(parse.doc, index);
          const half = Math.floor(all.length / 2);
          a = { kind: "insert", at: all[rng.int(0, Math.max(0, half - 3))]!, text: " new" };
          b = { kind: "insert", at: all[rng.int(half + 3, all.length - 1)] ?? all[all.length - 1]!, text: "Z" };
        }
        const s1 = applyOp(state0, b);
        const s2 = s1 === null ? null : applyOp(s1, a);
        if (s2 === null) continue;
        const regions = scanPendingRegions(s2.doc);
        if (regions.length !== 2) continue;
        const ds = regions.map((reg) => snapshotRegionPayload(s2.doc, reg, parse));
        if (ds.some((d) => d === null)) continue;
        const [d0, d1] = ds as [SuggestPayloadDescriptor, SuggestPayloadDescriptor];
        const r0 = range(d0);
        const r1 = range(d1);
        if (r0.end >= r1.start && r1.end >= r0.start) {
          tally.pairsTouching++;
          continue;
        }
        tally.pairs++;
        const want = sig(acceptAll(s2.doc));
        for (const order of [[0, 1], [1, 0]] as const) {
          const { store, version } = await storeWith(base.source);
          let added: { version: string; ids: string[] };
          try {
            added = await addSuggestions(store, version, [d0, d1]);
          } catch (err) {
            failures.push(`(4) host refused: ${String(err)} seed ${seed} ${JSON.stringify([d0, d1])}`);
            continue;
          }
          const accepted = await acceptInOrder(store, added.version, order.map((i) => added.ids[i]!));
          const got = sig(parseMarkdownToPm(accepted.content, schema).doc);
          const firstOnly = accepted.errors.length > 0 && orphanOnly(base.source, [d0, d1], order, accepted);
          if (firstOnly) tally.firstOnlyOrphan++;
          if (!firstOnly && (accepted.errors.length > 0 || got !== want)) {
            failures.push(
              `(4) order ${order.join("")}: ${JSON.stringify(accepted.errors)} got ${JSON.stringify(accepted.content)} seed ${seed} slice ${JSON.stringify(base.source.slice(block.from, block.to))} ${JSON.stringify([d0, d1])}`
            );
          }
        }
      }
    }, 120_000);
  }

  it("totals", () => {
    process.stdout.write(`[rv3 refusals] ${refusals.join("\n")}\n[rv3 tally] ${JSON.stringify(tally)}\n[rv3 failures ${failures.length}]\n${failures.slice(0, 12).join("\n")}\n`);
    expect(tally.singles).toBeGreaterThan(60);
    expect(tally.reprojected).toBeGreaterThan(0);
    expect(failures.slice(0, 5)).toEqual([]);
  });
});

// -- Pre-existing classes, pinned as parity with a plain block on main ----------------------

/** PM position right after the first occurrence of `needle` inside one text node. */
function posAfter(doc: PMNode, needle: string): number {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.isText) {
      const i = (node.text ?? "").indexOf(needle);
      if (i >= 0) at = pos + i + needle.length;
    }
    return true;
  });
  if (at < 0) throw new Error(`needle ${needle} not found`);
  return at;
}

/** Type `first` at an offset into item 2 and `second` after a needle; add both; accept in each order. */
async function twoInList(listBlock: string, first: [number, string], second: [string, string]) {
  const { source } = await storeWith(`Intro para.\n\n${listBlock}\n\nOutro para.\n`);
  const parse = parseMarkdownToPm(source, schema);
  const tbs = textblocksOf(parse.doc, 1);
  let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  const at1 = tbs[1]!.from + first[0];
  state = state.apply(buildTypeOverTr(state, at1, at1, first[1])!);
  const at2 = posAfter(state.doc, second[0]);
  state = state.apply(buildTypeOverTr(state, at2, at2, second[1])!);
  const ds = scanPendingRegions(state.doc).map((r) => snapshotRegionPayload(state.doc, r, parse)!);
  const want = sig(acceptAll(state.doc));
  const results: Array<{ order: string; errors: string[]; same: boolean }> = [];
  for (const order of [[0, 1], [1, 0]] as const) {
    const { store, version } = await storeWith(source);
    const added = await addSuggestions(store, version, ds);
    const accepted = await acceptInOrder(store, added.version, order.map((i) => added.ids[i]!));
    results.push({ order: order.join(""), errors: accepted.errors, same: sig(parseMarkdownToPm(accepted.content, schema).doc) === want });
  }
  return { ds, results, triggered: anchorsByChangedSpan(parse.doc.child(1)) || parse.blocks[1]!.reprojected === true };
}

describe("#1456 re-verify 3: pre-existing classes (no worse than a plain block on main)", () => {
  afterEach(async () => {
  });

  // #1514: a plain list's quotes now stay inside the item the host places
  // within (pm-suggest-payload.ts `placementScope`), so neither crosses the
  // boundary and both orders land; before, the plain list's quote crossed it
  // and both orders orphaned. The triggered list's minimal span still crosses.
  it("a quote crossing a list-item boundary orphans while another suggestion's envelope sits there: a plain list now stays in its item and lands both orders, a triggered one fails at most one", async () => {
    const plain = await twoInList("- review beta agent review draft beta\n- review notes review gamma alpha agent beta", [4, "word "], ["d", " new"]);
    const trig = await twoInList("- review beta agent review draft beta\n- review notes review gamma ~alpha~ ~agent~ beta", [4, "word "], ["d", " new"]);
    expect([plain.triggered, trig.triggered]).toEqual([false, true]);
    expect(plain.ds).toHaveLength(2);
    for (const d of plain.ds) {
      expect(d.blockFallback).toBe(false);
      expect(d.anchor).not.toContain("\n");
    }
    expect(plain.results).toHaveLength(2);
    for (const r of plain.results) expect(r).toMatchObject({ errors: [], same: true });
    expect(trig.results.filter((r) => r.errors.length > 0).length).toBeLessThanOrEqual(1);
    for (const r of trig.results) expect(r.errors.every((e) => e === "suggestion_orphaned")).toBe(true);
  });

  // A repeat bounded by comment chips cannot be grown unique, and the host's
  // nearest-at-or-before rule would bind the quote to the LATER repeat (wrong
  // bytes). #1532 item 5: such a region is refused rather than sent, in a
  // triggered block and a plain one alike.
  const chip = (id: string) => `<!--@draftmesh{"type":"comment","id":"${id}","payload":{"text":"hi"}}-->`;
  async function typedAfterFirstDup(para: string): Promise<string> {
    const { store, version, source } = await storeWith(`Intro.\n\n${para}\n\nOutro.\n`);
    const parse = parseMarkdownToPm(source, schema);
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const at = posAfter(parse.doc, "dup");
    const state = state0.apply(buildTypeOverTr(state0, at, at, "Z")!);
    const d = snapshotRegion(state.doc, scanPendingRegions(state.doc)[0]!, parse);
    if (d === null) return "null";
    if ("refused" in d) return `refused: ${d.reason}`;
    const added = await addSuggestions(store, version, [d]);
    const accepted = await acceptInOrder(store, added.version, added.ids);
    expect(accepted.errors).toEqual([]);
    return accepted.content.replace(/<!--[^]*?-->/g, "<C>");
  }
  for (const spacing of [" ", ""]) {
    it(`a chip-bounded repeat (spacing ${JSON.stringify(spacing)}): the triggered block and the plain block both refuse it`, async () => {
      const sp = spacing;
      const trig = await typedAfterFirstDup(`Alpha ~~x~~ ${chip("c-1")}${sp}dup${sp}${chip("c-2")}${sp}dup end.`);
      const plain = await typedAfterFirstDup(`Alpha ${chip("c-1")}${sp}dup${sp}${chip("c-2")}${sp}dup end.`);
      expect(trig).toBe(`refused: ${PROSE_MARKER_SUGGEST_REASON}`);
      expect(plain).toBe(trig);
    });
  }
});

// #1514 verify: the item-scoped insert window falls back to the block's window
// when the host cannot place in the item. A last item with no newline after it
// gets no in-item placement (engine list-marker-placement.ts returns null), and
// the end-of-document path then binds the quote nearest the list's start, so an
// item-scoped window that repeats an earlier item's text was refused
// (bad_request) and the typed suggestion was dropped.
describe("#1514 verify: an insert in a list's last item at end of document", () => {
  afterEach(async () => {
  });

  async function typeIntoItem2(body: string, offset: (from: number, to: number) => number, text: string) {
    const { store, version, source } = await storeWith(body);
    expect(source).toBe(body);
    const parse = parseMarkdownToPm(source, schema);
    const item = textblocksOf(parse.doc, 0)[1]!;
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const at = offset(item.from, item.to);
    const state = state0.apply(buildTypeOverTr(state0, at, at, text)!);
    const regions = scanPendingRegions(state.doc);
    expect(regions).toHaveLength(1);
    const d = snapshotRegionPayload(state.doc, regions[0]!, parse)!;
    const added = await addSuggestions(store, version, [d]);
    const accepted = await acceptInOrder(store, added.version, added.ids);
    return { d, accepted };
  }

  const cases: Array<[string, (from: number, to: number) => number, string, string]> = [
    ["typed at the item's end", (_from, to) => to, " end", "- the\n- the end"],
    ["typed at the item's start", (from) => from, "new ", "- the\n- new the"],
    ["typed inside the item's word", (from) => from + 1, "Q", "- the\n- tQhe"],
  ];
  for (const [name, offset, text, want] of cases) {
    it(`${name}, no trailing newline: the suggestion posts and accepts`, async () => {
      const { accepted } = await typeIntoItem2("- the\n- the", offset, text);
      expect(accepted.errors).toEqual([]);
      expect(accepted.content).toBe(want);
    });
    it(`${name}, with a trailing newline: the anchor stays inside the item and accepts`, async () => {
      const { d, accepted } = await typeIntoItem2("- the\n- the\n", offset, text);
      expect(d.anchor).not.toContain("\n");
      expect(accepted.errors).toEqual([]);
      expect(accepted.content).toBe(`${want}\n`);
    });
  }
});
