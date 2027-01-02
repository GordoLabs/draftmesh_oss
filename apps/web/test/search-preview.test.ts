import { describe, expect, it } from "vitest";
import { previewBlocks } from "../src/ui/search-preview";

const MARKER = '<!-- @draftmesh{"v":1,"id":"c-1","kind":"comment"} -->';
const filler = Array.from({ length: 30 }, (_, i) => `Filler paragraph ${i}.`).join("\n\n");

describe("previewBlocks", () => {
  it("starts at the top, without front matter, for a match near it", () => {
    const content = "---\ntitle: x\n---\n# Plans\n\nSome **bold** text\nover two lines.\n\n- one\n- two\n";
    expect(previewBlocks(content, undefined)).toEqual([
      { kind: "heading", text: "Plans" },
      { kind: "text", text: "Some bold text over two lines." },
      expect.objectContaining({ kind: "item" }),
      expect.objectContaining({ kind: "item" }),
    ]);
  });

  it("starts at the heading above a match further down, also after markers", () => {
    const content = `# Top\n\n${MARKER.repeat(40)}\n\n${filler}\n\n## Billing\n\nThe needle is here.\n`;
    expect(previewBlocks(content, content.indexOf("needle"))).toEqual([
      { kind: "heading", text: "Billing" },
      { kind: "text", text: "The needle is here." },
    ]);
  });

  it("has nothing to show for an empty document", () => {
    expect(previewBlocks("", 0)).toEqual([]);
  });
});
