import { describe, it, expect } from "vitest";
import { computeBlocks, blockAt } from "../../src/editor/block-model";

describe("computeBlocks", () => {
  it("splits a doc into ordered top-level blocks with kinds", () => {
    const doc = "# Title\n\nA paragraph.\n\n- one\n- two\n";
    const blocks = computeBlocks(doc);
    expect(blocks.map((b) => b.kind)).toEqual(["ATXHeading1", "Paragraph", "BulletList"]);
    // ranges are contiguous-ish and in order
    expect(blocks[0]!.from).toBe(0);
    expect(doc.slice(blocks[1]!.from, blocks[1]!.to)).toBe("A paragraph.");
    expect(blocks[2]!.from).toBeGreaterThan(blocks[1]!.to);
  });

  describe("issue #1179: an indented CodeBlock's range starts at its line start", () => {
    it("Maya's README: the slice carries the first line's 4-space indent", () => {
      const doc = "## Install\n\n    pnpm install\n    pnpm build\n    ./bin/mesh-runner --config runner.toml\n";
      const blocks = computeBlocks(doc);
      expect(blocks.map((b) => b.kind)).toEqual(["ATXHeading2", "CodeBlock"]);
      const code = blocks[1]!;
      expect(code.from).toBe(doc.indexOf("    pnpm install"));
      expect(doc.slice(code.from, code.to)).toBe(
        "    pnpm install\n    pnpm build\n    ./bin/mesh-runner --config runner.toml"
      );
    });

    it("a tab-indented code block starts at its tab", () => {
      const doc = "Intro.\n\n\tpnpm install\n\tpnpm build\n";
      const blocks = computeBlocks(doc);
      const code = blocks.find((b) => b.kind === "CodeBlock")!;
      expect(code.from).toBe(doc.indexOf("\tpnpm install"));
      expect(doc.slice(code.from, code.to).startsWith("\tpnpm install")).toBe(true);
    });

    it("a CodeBlock right after frontmatter starts at its line start, never before the frontmatter end", () => {
      const doc = "---\ntitle: T\n---\n    code line\n";
      const blocks = computeBlocks(doc);
      expect(blocks.map((b) => b.kind)).toEqual(["Frontmatter", "CodeBlock"]);
      expect(blocks[1]!.from).toBe(blocks[0]!.to);
      expect(doc.slice(blocks[1]!.from, blocks[1]!.to)).toBe("    code line");
    });

    it("a CodeBlock at document start is widened to offset 0", () => {
      const doc = "    ---\n";
      const blocks = computeBlocks(doc);
      expect(blocks).toEqual([{ from: 0, to: 7, kind: "CodeBlock" }]);
    });

    it("a paragraph with 1-3 leading spaces keeps Lezer's range (only CodeBlock widens)", () => {
      const doc = "First.\n\n   lead paragraph\n";
      const blocks = computeBlocks(doc);
      expect(blocks.map((b) => b.kind)).toEqual(["Paragraph", "Paragraph"]);
      expect(blocks[1]!.from).toBe(doc.indexOf("lead paragraph"));
    });

    it("a heading with leading spaces keeps Lezer's range", () => {
      const doc = "  ## Heading\n";
      const blocks = computeBlocks(doc);
      expect(blocks[0]!.kind).toBe("ATXHeading2");
      expect(blocks[0]!.from).toBe(2);
    });
  });

  it("blockAt finds the block containing an offset", () => {
    const doc = "# Title\n\nA paragraph.";
    const blocks = computeBlocks(doc);
    const p = blockAt(blocks, doc.indexOf("paragraph"));
    expect(p?.kind).toBe("Paragraph");
    expect(blockAt(blocks, doc.length + 5)).toBeNull();
  });
});
