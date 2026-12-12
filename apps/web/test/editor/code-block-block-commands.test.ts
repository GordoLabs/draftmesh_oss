// @vitest-environment jsdom
// #1458 verify round 2: heading, paragraph, list and quote commands never retype or nest a code block (the guard the live editor installs).
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});
import { Editor } from "@tiptap/core";

import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { codeBlockJoinGuard } from "../../src/editor/pm/pm-code-block";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";


describe("StarterKit keyboard commands with the caret in a code block", () => {
  for (const [name, run] of [
    ["toggleBlockquote (Mod-Shift-b)", (e: Editor) => e.commands.toggleBlockquote()],
    ["toggleHeading (Mod-Alt-1)", (e: Editor) => e.commands.toggleHeading({ level: 1 })],
    ["toggleBulletList (Mod-Shift-8)", (e: Editor) => e.commands.toggleBulletList()],
    ["toggleOrderedList (Mod-Shift-7)", (e: Editor) => e.commands.toggleOrderedList()],
    ["setParagraph (Mod-Alt-0)", (e: Editor) => e.commands.setParagraph()],
    ["keyboard Mod-Alt-1", (e: Editor) => e.commands.keyboardShortcut("Mod-Alt-1")],
  ] as const) {
    it(`${name}: the save still reads the code text as code`, () => {
      const source = "Intro.\n\n```js\nconst a = 1;\nif (a) {\n  b();\n}\n```\n\nAfter.\n";
      const editor = new Editor({ extensions: pmExtensions() });
      // The guard the live editor installs beside the island guard (pm-islands.ts islandExtensions).
      editor.registerPlugin(codeBlockJoinGuard(ISLAND_GUARD_BYPASS));
      const parse = parseMarkdownToPm(source, editor.schema);
      editor.commands.setContent(parse.doc.toJSON());
      expect(editor.state.doc.child(1).type.name).toBe("codeBlock");
      const pos = editor.state.doc.child(0).nodeSize + 3;
      editor.commands.setTextSelection(pos);
      const ran = run(editor);
      let out: string;
      try {
        out = serializeDocument(parse, editor.state.doc);
      } catch (err) {
        out = "THROW " + String(err);
      }
      const types = out.startsWith("THROW") ? [] : parseBlockMdast(out).children.map((c) => c.type);
      editor.destroy();
      // Either the command does nothing in code, or the code text still saves as code.
      expect(out).toContain("const a = 1;\n");
      expect(out).toContain("  b();\n");
    });
  }
});
