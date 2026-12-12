import { describe, it, expect } from "vitest";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema, pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";

describe("pm-suggest-marks", () => {
  it("registers suggestIns and suggestDel with no attrs", () => {
    const schema = buildPmSchema();
    const suggestIns = schema.marks.suggestIns;
    const suggestDel = schema.marks.suggestDel;
    expect(suggestIns).toBeDefined();
    expect(suggestDel).toBeDefined();
    expect(Object.keys(suggestIns!.spec.attrs ?? {})).toHaveLength(0);
    expect(Object.keys(suggestDel!.spec.attrs ?? {})).toHaveLength(0);
  });

  it("suggestIns is inclusive, suggestDel is not", () => {
    const schema = buildPmSchema();
    expect(schema.marks.suggestIns!.spec.inclusive).not.toBe(false);
    expect(schema.marks.suggestDel!.spec.inclusive).toBe(false);
  });

  it("mutually excludes: adding one to a set drops the other", () => {
    const schema = buildPmSchema();
    const ins = schema.marks.suggestIns!.create();
    const del = schema.marks.suggestDel!.create();

    const withIns = ins.addToSet([]);
    const withDelAdded = del.addToSet(withIns);
    expect(withDelAdded.some((m) => m.type.name === "suggestIns")).toBe(false);
    expect(withDelAdded.some((m) => m.type.name === "suggestDel")).toBe(true);

    const withDel = del.addToSet([]);
    const withInsAdded = ins.addToSet(withDel);
    expect(withInsAdded.some((m) => m.type.name === "suggestDel")).toBe(false);
    expect(withInsAdded.some((m) => m.type.name === "suggestIns")).toBe(true);
  });

  it("applying suggestDel over a parsed doc keeps text unchanged and marks the range", () => {
    const schema = buildPmSchema();
    const { doc } = parseMarkdownToPm("Hello world\n", schema);
    const state0 = EditorState.create({ schema, doc });

    // "Hello world" paragraph: text starts at pos 1.
    const from = 1;
    const to = from + "Hello".length;
    const tr = state0.tr.addMark(from, to, schema.marks.suggestDel!.create());
    const nextDoc = state0.apply(tr).doc;

    expect(nextDoc.textBetween(0, nextDoc.content.size, "\n", "\n")).toBe(
      doc.textBetween(0, doc.content.size, "\n", "\n")
    );

    let sawMark = false;
    nextDoc.nodesBetween(from, to, (node) => {
      if (node.isText && schema.marks.suggestDel!.isInSet(node.marks)) sawMark = true;
    });
    expect(sawMark).toBe(true);
  });

  it("leaves the rest of the schema unchanged", () => {
    const schema = buildPmSchema();
    expect(schema.marks.bold).toBeDefined();
    expect(schema.marks.italic).toBeDefined();
    expect(schema.marks.code).toBeDefined();
    expect(schema.marks.link).toBeDefined();
    expect(schema.nodes.opaqueBlock).toBeDefined();
    expect(schema.nodes.markerChip).toBeDefined();

    const names = pmExtensions().map((ext) => ext.name);
    expect(names).toContain("opaqueBlock");
    expect(names).toContain("markerChip");
    expect(names).toContain("suggestIns");
    expect(names).toContain("suggestDel");
  });

  describe("code mark exclusivity (suggest-capture byte-leak fix)", () => {
    // StarterKit's bundled Code mark ships `excludes: "_"` (ALL marks).
    // ProseMirror's Mark.addToSet silently DROPS an added mark when an
    // existing mark in the set excludes it, so addMark(suggestIns/suggestDel)
    // on code-span text was a silent no-op — a byte leak for the
    // suggest-capture pipeline (stamped ins could never be stripped;
    // committed-text deletes over code were invisible no-ops). pm-schema.ts
    // re-registers Code with a narrowed `excludes` that keeps it exclusive
    // against real formatting marks but lets it coexist with the
    // pending-suggestion marks. This test pins BOTH the exact mark set and
    // the exact excludes string, so adding a new formatting mark to this
    // schema fails loudly here instead of silently becoming code-compatible.
    it("pins the full mark set and code's narrowed excludes string", () => {
      const schema = buildPmSchema();
      expect(Object.keys(schema.marks).sort()).toEqual(
        ["bold", "code", "italic", "link", "strike", "suggestDel", "suggestIns"].sort()
      );
      expect(schema.marks.code!.spec.excludes).toBe("code bold italic link strike");
    });

    it("addToSet: suggestIns/suggestDel coexist with code (the fix)", () => {
      const schema = buildPmSchema();
      const codeMark = schema.marks.code!.create();
      const withCode = codeMark.addToSet([]);

      const withIns = schema.marks.suggestIns!.create().addToSet(withCode);
      expect(withIns.some((m) => m.type.name === "code")).toBe(true);
      expect(withIns.some((m) => m.type.name === "suggestIns")).toBe(true);

      const withDel = schema.marks.suggestDel!.create().addToSet(withCode);
      expect(withDel.some((m) => m.type.name === "code")).toBe(true);
      expect(withDel.some((m) => m.type.name === "suggestDel")).toBe(true);
    });

    it("addToSet: code's exclusivity against real formatting marks is preserved", () => {
      // ProseMirror's addToSet(set): when adding `this` onto a set containing
      // `other`, `other.type.excludes(this.type) === true` means the ADDED
      // mark is dropped and the existing one wins (returns the set
      // unchanged). code's excludes includes bold/italic/link, so — same as
      // the original excludes:"_" behavior — trying to add a formatting mark
      // on top of code drops the formatting mark; code stays.
      const schema = buildPmSchema();
      const codeMark = schema.marks.code!.create();
      const withCode = codeMark.addToSet([]);

      const withBold = schema.marks.bold!.create().addToSet(withCode);
      expect(withBold.some((m) => m.type.name === "code")).toBe(true);
      expect(withBold.some((m) => m.type.name === "bold")).toBe(false);

      const withItalic = schema.marks.italic!.create().addToSet(withCode);
      expect(withItalic.some((m) => m.type.name === "code")).toBe(true);
      expect(withItalic.some((m) => m.type.name === "italic")).toBe(false);

      const withLink = schema.marks.link!.create({ href: "https://example.com" }).addToSet(withCode);
      expect(withLink.some((m) => m.type.name === "code")).toBe(true);
      expect(withLink.some((m) => m.type.name === "link")).toBe(false);

      // And symmetrically: adding code onto a set that already has a
      // formatting mark replaces it — code wins either way.
      const boldFirst = schema.marks.bold!.create().addToSet([]);
      const codeOverBold = codeMark.addToSet(boldFirst);
      expect(codeOverBold.some((m) => m.type.name === "bold")).toBe(false);
      expect(codeOverBold.some((m) => m.type.name === "code")).toBe(true);

      // code is still exclusive against itself.
      const anotherCode = schema.marks.code!.create().addToSet(withCode);
      expect(anotherCode.filter((m) => m.type.name === "code")).toHaveLength(1);
    });
  });
});
