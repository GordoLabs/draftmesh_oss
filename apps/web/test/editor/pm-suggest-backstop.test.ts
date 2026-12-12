import { describe, it, expect } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { EditorState } from "@tiptap/pm/state";
import { history, undo } from "@tiptap/pm/history";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";
import {
  buildDeleteCaptureTr,
  buildTypeOverTr,
  suggestCapturePlugins,
} from "../../src/editor/pm/pm-suggest-capture";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../../src/connection/telemetry";

const schema = buildPmSchema();

/** Recording Telemetry stub: captures every emitted (event, tags) pair in order. */
function recordingTelemetry(): {
  telemetry: Telemetry;
  events: { event: WebTelemetryEvent; tags?: TelemetryTags }[];
} {
  const events: { event: WebTelemetryEvent; tags?: TelemetryTags }[] = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
    events,
  };
}

function makeState(doc: PMNode, telemetry?: Telemetry): EditorState {
  return EditorState.create({
    schema,
    doc,
    plugins: [...suggestCapturePlugins({ telemetry }), history()],
  });
}

/** Doc built by parsing plain markdown text into a single paragraph. */
function textDoc(text: string): PMNode {
  return parseMarkdownToPm(`${text}\n`, schema).doc;
}

/** Assert a root transaction is blocked: `applyTransaction` reports zero applied transactions and the state is unchanged (same object — see prosemirror-state's applyTransaction early return). */
function expectBlocked(state: EditorState, tr: Transaction): void {
  const result = state.applyTransaction(tr);
  expect(result.transactions.length).toBe(0);
  expect(result.state).toBe(state);
  expect(result.state.doc.eq(state.doc)).toBe(true);
}

/** Assert a root transaction is allowed (root applies; appended transactions, e.g. the stamp plugin's, may follow). */
function expectAllowed(state: EditorState, tr: Transaction): EditorState {
  const result = state.applyTransaction(tr);
  expect(result.transactions.length).toBeGreaterThan(0);
  expect(result.state).not.toBe(state);
  return result.state;
}

describe("suggestCaptureBackstopPlugin", () => {
  it("blocks a paragraph split (Enter)", () => {
    const doc = textDoc("Hello world");
    const state = makeState(doc);
    // Any position strictly inside the paragraph's text is a valid split point.
    expectBlocked(state, state.tr.split(6));
  });

  it("blocks a paragraph join", () => {
    const p1 = schema.nodes.paragraph!.create(null, [schema.text("aaaa")]);
    const p2 = schema.nodes.paragraph!.create(null, [schema.text("bbbb")]);
    const doc = schema.nodes.doc!.create(null, [p1, p2]);
    const state = makeState(doc);
    const boundary = p1.nodeSize; // the shared position between p1's end and p2's start
    expectBlocked(state, state.tr.join(boundary));
  });

  it("blocks inserting a new block node", () => {
    const doc = textDoc("Hello world");
    const state = makeState(doc);
    const newPara = schema.nodes.paragraph!.create(null, [schema.text("new block")]);
    expectBlocked(state, state.tr.insert(doc.content.size, newPara));
  });

  it("blocks a delete spanning a whole block including its boundaries", () => {
    const p1 = schema.nodes.paragraph!.create(null, [schema.text("aaaa")]);
    const p2 = schema.nodes.paragraph!.create(null, [schema.text("bbbb")]);
    const doc = schema.nodes.doc!.create(null, [p1, p2]);
    const state = makeState(doc);
    expectBlocked(state, state.tr.delete(0, p1.nodeSize));
  });

  it("blocks a formatting-mark toggle (AddMarkStep on bold)", () => {
    const doc = textDoc("Hello world");
    const state = makeState(doc);
    expectBlocked(state, state.tr.addMark(1, 6, schema.marks.bold!.create()));
  });

  it("blocks removing a formatting mark (RemoveMarkStep on bold)", () => {
    const boldMark = schema.marks.bold!.create();
    const para = schema.nodes.paragraph!.create(null, [schema.text("Hello", [boldMark])]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);
    expectBlocked(state, state.tr.removeMark(1, 6, schema.marks.bold!));
  });

  it("blocks an attribute change (setNodeAttribute on a heading)", () => {
    const heading = schema.nodes.heading!.create({ level: 1 }, [schema.text("Title")]);
    const doc = schema.nodes.doc!.create(null, [heading]);
    const state = makeState(doc);
    expectBlocked(state, state.tr.setNodeAttribute(0, "level", 2));
  });

  it("blocks removing unmarked plain text", () => {
    const doc = textDoc("Hello world");
    const state = makeState(doc);
    expectBlocked(state, state.tr.delete(1, 6)); // "Hello"
  });

  it("blocks removing already-suggestDel text (outside the capture builders)", () => {
    const delMark = schema.marks.suggestDel!.create();
    const para = schema.nodes.paragraph!.create(null, [schema.text("Hello", [delMark])]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);
    expectBlocked(state, state.tr.delete(1, 6));
  });

  it("allows removing suggestIns text directly (retraction shape)", () => {
    const insMark = schema.marks.suggestIns!.create();
    const para = schema.nodes.paragraph!.create(null, [schema.text("Hello", [insMark])]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);
    expectAllowed(state, state.tr.delete(1, 6));
  });

  it("allows a plain text-only insert, which the stamp plugin then marks suggestIns", () => {
    const doc = textDoc("Hello world");
    const state = makeState(doc);
    const result = state.applyTransaction(state.tr.insert(7, schema.text("X")));
    expect(result.transactions.length).toBe(2); // root insert + appended stamp
    let sawIns = false;
    result.state.doc.descendants((node) => {
      if (node.isText && node.text === "X" && schema.marks.suggestIns!.isInSet(node.marks)) sawIns = true;
    });
    expect(sawIns).toBe(true);
  });

  it("lets an ISLAND_GUARD_BYPASS whole-doc replacement through untouched (no stamping either)", () => {
    const doc = textDoc("Hello world");
    const state = makeState(doc);
    const replacement = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [schema.text("Replaced entirely")]),
    ]);
    let tr = state.tr.replaceWith(0, state.doc.content.size, replacement.content);
    tr = tr.setMeta(ISLAND_GUARD_BYPASS, true);
    const result = state.applyTransaction(tr);
    expect(result.transactions.length).toBe(1); // bypass allowed; stamp plugin also stands down
    expect(result.state.doc.textContent).toBe("Replaced entirely");
  });

  it("telemetry: fires capture_blocked with the right reason for a blocked transaction, and not at all for allowed/bypass ones", () => {
    const { telemetry, events } = recordingTelemetry();
    const doc = textDoc("Hello world");
    const state = makeState(doc, telemetry);

    // Blocked: formatting mark.
    state.applyTransaction(state.tr.addMark(1, 6, schema.marks.bold!.create()));
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ event: "web.suggest.capture_blocked", tags: { reason: "format-mark" } });

    // Allowed: plain insert (+ stamp) — no additional telemetry.
    state.applyTransaction(state.tr.insert(7, schema.text("X")));
    expect(events).toHaveLength(1);

    // Bypass — no additional telemetry.
    let bypassTr = state.tr.replaceWith(0, state.doc.content.size, schema.text("bypassed"));
    bypassTr = bypassTr.setMeta(ISLAND_GUARD_BYPASS, true);
    state.applyTransaction(bypassTr);
    expect(events).toHaveLength(1);
  });

  it("builders still pass with the backstop active: type-over + backspace sequence applies cleanly", () => {
    const doc = textDoc("Hello world");
    let state = makeState(doc);

    const typeOverTr = buildTypeOverTr(state, 1, 6, "Howdy"); // type over "Hello"
    expect(typeOverTr).not.toBeNull();
    let result = state.applyTransaction(typeOverTr!);
    expect(result.transactions.length).toBeGreaterThan(0);
    state = result.state;

    const backspaceTr = buildDeleteCaptureTr(state, state.selection.from - 1, state.selection.from, -1);
    expect(backspaceTr).not.toBeNull();
    result = state.applyTransaction(backspaceTr!);
    expect(result.transactions.length).toBeGreaterThan(0);
    state = result.state;

    // Undo/redo (history) also passes the backstop — each inverse is itself
    // a mark op or a delete-of-suggestIns/insert-of-removed-content shape.
    let undone: EditorState | null = null;
    const ok = undo(state, (tr) => {
      undone = state.apply(tr);
    });
    expect(ok).toBe(true);
    expect(undone).not.toBeNull();
  });

  it("mark-inheritance fix: plain text typed strictly inside a suggestDel span is stamped suggestIns, not left as suggestDel", () => {
    const delMark = schema.marks.suggestDel!.create();
    const para = schema.nodes.paragraph!.create(null, [schema.text("Hello", [delMark])]);
    const doc = schema.nodes.doc!.create(null, [para]);
    const state = makeState(doc);

    // Insert plain (unmarked-at-call-site) text at position 3 (inside "Hello",
    // between 'H' and 'e' — pos 1 is right before 'H'). PM mark inheritance
    // means this insertText call picks up the surrounding suggestDel mark.
    const tr = state.tr.insertText("X", 3);
    const result = state.applyTransaction(tr);
    expect(result.transactions.length).toBeGreaterThan(0); // root insert + appended stamp fix-up

    let sawIns = false;
    let sawDel = false;
    result.state.doc.descendants((node) => {
      if (!node.isText || node.text !== "X") return;
      if (schema.marks.suggestIns!.isInSet(node.marks)) sawIns = true;
      if (schema.marks.suggestDel!.isInSet(node.marks)) sawDel = true;
    });
    expect(sawIns).toBe(true);
    expect(sawDel).toBe(false);
  });
});
