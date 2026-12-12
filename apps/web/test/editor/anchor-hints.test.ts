import { describe, it, expect, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  anchorFromBlockRange,
  anchorStillValid,
  submitComment,
  tableSafeCommentAnchor,
} from "../../src/editor/anchor-hints";
import type { MarkerOpStore } from "../../src/workspaces/marker-op-store";

// Cases moved from annotation-controller.test.ts with the helpers (#1462 U6.3).
describe("anchor-hints", () => {
  it("submitComment issues an add op", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const store = { submit } as unknown as MarkerOpStore;
    await submitComment(store, "w", "p.md", { quote: "word", spliceByteOffset: 2 }, "nice", "V3");
    expect(submit).toHaveBeenCalledWith("w", "p.md",
      { kind: "add", anchor: { quote: "word", spliceByteOffset: 2 }, text: "nice", mentions: [] }, "V3");
  });

  it("submitComment forwards structured mentions into the add op", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const store = { submit } as unknown as MarkerOpStore;
    const mentions = [{ name: "Maya", principalId: "01H" }];
    await submitComment(store, "w", "p.md", { quote: "word", spliceByteOffset: 2 }, "hi @Maya", "V3", mentions);
    expect(submit).toHaveBeenCalledWith("w", "p.md",
      { kind: "add", anchor: { quote: "word", spliceByteOffset: 2 }, text: "hi @Maya", mentions }, "V3");
  });

  describe("anchorFromBlockRange (WEB-011 block-hover)", () => {
    it("anchors to the block's own [from, to) range — never a text search", () => {
      const doc = "# Plan\n\nship by Q3\n\nOther content.";
      const from = doc.indexOf("ship by Q3");
      const to = from + "ship by Q3".length;
      expect(anchorFromBlockRange(doc, from, to)).toEqual({ quote: "ship by Q3", spliceByteOffset: from });
    });

    it("truncates the quote to maxChars for a long block", () => {
      const body = "x".repeat(500);
      const doc = `intro\n\n${body}`;
      const from = doc.indexOf(body);
      const to = from + body.length;
      const anchor = anchorFromBlockRange(doc, from, to, 50);
      expect(anchor).toEqual({ quote: "x".repeat(50), spliceByteOffset: from });
    });

    it("returns null for a whitespace-only block", () => {
      const doc = "a\n\n   \n\nb";
      const from = doc.indexOf("   ");
      const to = from + 3;
      expect(anchorFromBlockRange(doc, from, to)).toBeNull();
    });
  });

  describe("anchorStillValid (review iteration 1, composing-anchor staleness guard)", () => {
    it("true when the doc slice at the anchor still equals the captured quote", () => {
      const doc = "a word here";
      expect(anchorStillValid(doc, { quote: "word", spliceByteOffset: doc.indexOf("word") })).toBe(true);
    });

    it("false when the buffer shifted out from under the anchor", () => {
      const original = "a word here";
      const anchor = { quote: "word", spliceByteOffset: original.indexOf("word") };
      const edited = "a longer word here"; // insertion before the anchor shifted "word"
      expect(anchorStillValid(edited, anchor)).toBe(false);
    });
  });
});

describe("tableSafeCommentAnchor (#1172 Unit 2)", () => {
  const TABLE = "| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R2 | Yes |";
  const SOURCE = `Intro.\n\n${TABLE}\n\nAfter.\n`;

  it("keeps a unique selection, widens a repeated cell value to its row, and leaves prose alone", () => {
    const r1 = { quote: "R1", spliceByteOffset: SOURCE.indexOf("R1") };
    expect(tableSafeCommentAnchor(SOURCE, r1)).toEqual(r1);
    const yes = { quote: "Yes", spliceByteOffset: SOURCE.indexOf("Yes") };
    expect(tableSafeCommentAnchor(SOURCE, yes)).toEqual({ quote: "| R1 | Yes |", spliceByteOffset: SOURCE.indexOf("| R1 |") });
    const intro = { quote: "Intro", spliceByteOffset: 0 };
    expect(tableSafeCommentAnchor(SOURCE, intro)).toBe(intro);
  });

  it("falls back to the whole table when even the row repeats, but not for a selection that leaves the table", () => {
    const twice = "| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R1 | Yes |";
    const source = `${twice}\n\nAfter.\n`;
    const yes = { quote: "Yes", spliceByteOffset: source.indexOf("Yes") };
    expect(tableSafeCommentAnchor(source, yes)).toEqual({ quote: twice, spliceByteOffset: 0 });
    const leaving = { quote: source.slice(yes.spliceByteOffset, source.indexOf("After") + 5), spliceByteOffset: yes.spliceByteOffset };
    expect(tableSafeCommentAnchor(source, leaving)).toBe(leaving);
  });
});

// #1462 U6.3: the ProseMirror surface and the neutral helpers it uses must not
// reach CodeMirror, directly or through annotation-controller.ts.
describe("anchor-hints import guard", () => {
  const editorDir = join(dirname(fileURLToPath(import.meta.url)), "../../src/editor");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return sourceFiles(full);
      return /\.(ts|tsx)$/.test(name) ? [full] : [];
    });
  }

  // Every module specifier in an import/export-from statement or a dynamic import().
  function specifiers(source: string): string[] {
    const out: string[] = [];
    const re = /\b(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']/gm;
    for (const m of source.matchAll(re)) out.push((m[1] ?? m[2] ?? m[3])!);
    return out;
  }

  function forbidden(spec: string): boolean {
    return spec.startsWith("@codemirror/") || /(^|\/)annotation-controller(\.js|\.ts)?$/.test(spec);
  }

  it("the specifier scan sees both import forms it guards", () => {
    const sample = [
      'import type { EditorView } from "@codemirror/view";',
      "import {\n  a,\n  b,\n} from '../annotation-controller';",
      'export { c } from "./x";',
      'const m = await import("@codemirror/state");',
    ].join("\n");
    expect(specifiers(sample).filter(forbidden)).toEqual([
      "@codemirror/view",
      "../annotation-controller",
      "@codemirror/state",
    ]);
  });

  // A relative specifier resolved to the source file it names (Bundler
  // resolution: no suffix, .ts/.tsx, or a directory index), or null when it
  // is not a source file under src/.
  function resolveRelative(from: string, spec: string): string | null {
    if (!spec.startsWith(".")) return null;
    const base = resolve(dirname(from), spec.replace(/\.js$/, ""));
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
      if (/\.(ts|tsx)$/.test(candidate) && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  }

  // Forbidden specifiers in `file` itself, and in every file it imports
  // relatively (one level), reported as `file -> dep: spec`.
  function offendersOf(file: string): string[] {
    const own = specifiers(readFileSync(file, "utf8"));
    const direct = own.filter(forbidden).map((spec) => `${relative(editorDir, file)}: ${spec}`);
    const viaDeps = own.flatMap((spec) => {
      const dep = resolveRelative(file, spec);
      if (dep === null) return [];
      return specifiers(readFileSync(dep, "utf8"))
        .filter(forbidden)
        .map((bad) => `${relative(editorDir, file)} -> ${relative(editorDir, dep)}: ${bad}`);
    });
    return [...direct, ...viaDeps];
  }

  it("the transitive scan follows a relative import one level", () => {
    const pmFile = join(editorDir, "pm", "pm-image-upload.ts");
    expect(resolveRelative(pmFile, "../image-upload")).toBe(join(editorDir, "image-upload.ts"));
    expect(resolveRelative(pmFile, "../image-upload.js")).toBe(join(editorDir, "image-upload.ts"));
    expect(resolveRelative(pmFile, "@tiptap/core")).toBeNull();
    // The Code adapter does import CodeMirror, so a file importing it is caught.
    const adapter = join(editorDir, "code-image-upload.ts");
    expect(specifiers(readFileSync(adapter, "utf8")).filter(forbidden)).not.toEqual([]);
  });

  it("anchor-hints.ts, image-upload.ts and every file under editor/pm/ reach nothing from @codemirror/* or annotation-controller, directly or one relative import away", () => {
    const files = [join(editorDir, "anchor-hints.ts"), join(editorDir, "image-upload.ts"), ...sourceFiles(join(editorDir, "pm"))];
    expect(files.length).toBeGreaterThan(10);
    expect(files.flatMap(offendersOf)).toEqual([]);
  });
});
