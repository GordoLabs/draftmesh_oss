/**
 * Issue #478 — planImageEmbed, the server half of the phone's "Add photo".
 *
 * Spec `specs/phone-image-upload-design.md` D5: the server builds `![alt](src)`
 * and places it at a block boundary. Every placement case below also asserts
 * the byte invariant the verb exists to keep: removing the inserted run (the
 * image line and only the line breaks added around it) gives back the
 * original document exactly — no existing byte, marker or otherwise, moves.
 */
import { describe, expect, it } from "vitest";
import {
  EMBED_IMAGE_ALT_MAX,
  embedAnchorStarts,
  isValidEmbedImageAlt,
  isValidEmbedImageSrc,
  planImageEmbed,
} from "../../src/docs/image-embed.js";

const SRC = "images/photo.jpg";
const ALT = "photo";
const IMG = `![${ALT}](${SRC})`;
const MARKER = '<!-- @draftmesh{"type":"comment","id":"01MARKER","author":"Priya","payload":{"text":"hm"}} -->';

/** Asserts the insert-only invariant: one contiguous run of line breaks + the image line. */
function expectInsertOnly(original: string, result: string): void {
  const idx = result.indexOf(IMG);
  expect(idx).toBeGreaterThanOrEqual(0);
  expect(result.indexOf(IMG, idx + 1)).toBe(-1);
  const added = result.length - original.length;
  for (let k = Math.max(0, idx - added); k <= idx; k += 1) {
    const inserted = result.slice(k, k + added);
    if (!inserted.includes(IMG)) continue;
    if (!/^(?:\r?\n)*$/.test(inserted.replace(IMG, ""))) continue;
    if (result.slice(0, k) + result.slice(k + added) === original) return;
  }
  throw new Error(`result is not the original plus one inserted image block:\n${JSON.stringify(result)}`);
}

function at(content: string, quote: string, occurrence = 0): { quote: string; spliceByteOffset: number } {
  let idx = -1;
  for (let i = 0; i <= occurrence; i += 1) idx = content.indexOf(quote, idx + 1);
  if (idx === -1) throw new Error(`fixture: ${JSON.stringify(quote)} not in content`);
  return { quote, spliceByteOffset: idx };
}

interface OkCase {
  name: string;
  content: string;
  after?: { quote: string; spliceByteOffset: number };
  expected: string;
}

const PARA = "# T\n\nAlpha beta gamma.\nsecond line.\n\nNext para.\n";
const FENCED = "Intro.\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\nAfter fence.\n";
const UNCLOSED = "Intro.\n\n~~~\ncode one\n\ncode two\n";
const HEADING = "# Title\nBody right under.\n";
const TIGHT = "Intro.\n\n- one\n- two\n- three\n\nAfter.\n";
const LOOSE = "- one\n\n- two\n\n- three\n\nAfter.\n";
const TABLE = "| a | b |\n| - | - |\n| c | d |\n\nAfter.\n";
const MARKED = `Alpha beta.${MARKER}\n\nNext.\n`;
const COMMENT_BLOCK = "Alpha.\n<!-- note\n\n```\n-->\nmore\n\nNext.\n";
const NO_EOL = "Para one.\n\nPara two.";
const CRLF = "# T\r\n\r\nAlpha beta.\r\nMore.\r\n\r\nNext.\r\n";
const ENDS_MARKER = `Body.\n${MARKER}`;
const DUP = "Same words.\n\nMiddle.\n\nSame words.\n\nEnd.\n";
const FRONTMATTER = "---\ntitle: x\n\nfoo: y\n---\nBody.\n";
const FENCE_FOLLOWS = "Para.\n```\ncode\n```\n";
const NL_THEN_MARKER = `Alpha beta gamma.\n${MARKER}\n\nNext.\n`;
const HEADING_MARKER = `# Title\n${MARKER}\nBody.\n`;
const FENCE_MARKER = `\`\`\`\ncode\n\`\`\`\n${MARKER}\nAfter.\n`;
// F2: a literal `<!--` in a code span and a literal `-->` in a later one are
// prose, not a comment region spanning the paragraphs between them.
const CODE_SPAN_ARROWS = "Use `<!--` to open a comment.\n\nLater paragraph text.\n\nClose it with `-->` here.\n\nLast para.\n";

const OK_CASES: OkCase[] = [
  {
    name: "quote ends mid-paragraph → the blank line after the paragraph",
    content: PARA,
    after: at(PARA, "beta"),
    expected: `# T\n\nAlpha beta gamma.\nsecond line.\n\n${IMG}\n\nNext para.\n`,
  },
  {
    name: "quote ends at the paragraph end → the blank line after it",
    content: PARA,
    after: at(PARA, "second line."),
    expected: `# T\n\nAlpha beta gamma.\nsecond line.\n\n${IMG}\n\nNext para.\n`,
  },
  {
    name: "inside a closed fence → after the closing fence line, never at the blank line inside it",
    content: FENCED,
    after: at(FENCED, "const a"),
    expected: `Intro.\n\n\`\`\`js\nconst a = 1;\n\nconst b = 2;\n\`\`\`\n\n${IMG}\n\nAfter fence.\n`,
  },
  {
    name: "inside an unclosed fence → end of file",
    content: UNCLOSED,
    after: at(UNCLOSED, "code one"),
    expected: `${UNCLOSED}\n${IMG}\n`,
  },
  {
    name: "on an ATX heading line → right after that line",
    content: HEADING,
    after: at(HEADING, "Title"),
    expected: `# Title\n\n${IMG}\n\nBody right under.\n`,
  },
  {
    name: "a tight list item → after the whole list",
    content: TIGHT,
    after: at(TIGHT, "two"),
    expected: `Intro.\n\n- one\n- two\n- three\n\n${IMG}\n\nAfter.\n`,
  },
  {
    name: "a loose list item → after the whole list, never between its items",
    content: LOOSE,
    after: at(LOOSE, "one"),
    expected: `- one\n\n- two\n\n- three\n\n${IMG}\n\nAfter.\n`,
  },
  {
    name: "a table cell → after the table",
    content: TABLE,
    after: at(TABLE, "c"),
    expected: `| a | b |\n| - | - |\n| c | d |\n\n${IMG}\n\nAfter.\n`,
  },
  {
    name: "a marker right after the quote → after the marker, which stays intact",
    content: MARKED,
    after: at(MARKED, "Alpha beta."),
    expected: `Alpha beta.${MARKER}\n\n${IMG}\n\nNext.\n`,
  },
  {
    name: "a multi-line comment holding a blank line and a fence-looking line → skipped over",
    content: COMMENT_BLOCK,
    after: at(COMMENT_BLOCK, "Alpha."),
    expected: `Alpha.\n<!-- note\n\n\`\`\`\n-->\nmore\n\n${IMG}\n\nNext.\n`,
  },
  {
    name: "no trailing newline → the last line is finished, then a blank line",
    content: NO_EOL,
    after: at(NO_EOL, "Para two"),
    expected: `Para one.\n\nPara two.\n\n${IMG}\n`,
  },
  {
    name: "CRLF document → CRLF line breaks",
    content: CRLF,
    after: at(CRLF, "beta"),
    expected: `# T\r\n\r\nAlpha beta.\r\nMore.\r\n\r\n${IMG}\r\n\r\nNext.\r\n`,
  },
  {
    name: "no after, document ends with a marker comment → after the marker",
    content: ENDS_MARKER,
    expected: `Body.\n${MARKER}\n\n${IMG}\n`,
  },
  {
    name: "no after → end of document",
    content: "Body.\n",
    expected: `Body.\n\n${IMG}\n`,
  },
  {
    name: "no after, document already ends with a blank line → no second blank line",
    content: "Body.\n\n",
    expected: `Body.\n\n${IMG}\n`,
  },
  {
    name: "no after, empty document → just the image line",
    content: "",
    expected: `${IMG}\n`,
  },
  {
    name: "duplicate quote, hint at the SECOND occurrence → after the second",
    content: DUP,
    after: at(DUP, "Same words.", 1),
    expected: `Same words.\n\nMiddle.\n\nSame words.\n\n${IMG}\n\nEnd.\n`,
  },
  {
    name: "duplicate quote, hint at the FIRST occurrence → after the first",
    content: DUP,
    after: at(DUP, "Same words.", 0),
    expected: `Same words.\n\n${IMG}\n\nMiddle.\n\nSame words.\n\nEnd.\n`,
  },
  {
    name: "a literal `<!--` in a code span is not a comment → right after its own paragraph",
    content: CODE_SPAN_ARROWS,
    after: { quote: "Use `<!--", spliceByteOffset: 0 },
    expected: `Use \`<!--\` to open a comment.\n\n${IMG}\n\nLater paragraph text.\n\nClose it with \`-->\` here.\n\nLast para.\n`,
  },
  {
    name: "quote inside a code-span false region is still prose → after its paragraph",
    content: CODE_SPAN_ARROWS,
    after: at(CODE_SPAN_ARROWS, "Later paragraph"),
    expected: `Use \`<!--\` to open a comment.\n\nLater paragraph text.\n\n${IMG}\n\nClose it with \`-->\` here.\n\nLast para.\n`,
  },
  {
    name: "quote inside frontmatter → after the frontmatter, never at its blank line",
    content: FRONTMATTER,
    after: at(FRONTMATTER, "title: x"),
    expected: `---\ntitle: x\n\nfoo: y\n---\n\n${IMG}\n\nBody.\n`,
  },
  {
    name: "quote ending with its line break, fence directly after → between the two blocks",
    content: FENCE_FOLLOWS,
    after: at(FENCE_FOLLOWS, "Para.\n"),
    expected: `Para.\n\n${IMG}\n\n\`\`\`\ncode\n\`\`\`\n`,
  },
  {
    name: "quote ending with its line break, own-line marker next → after the marker, never between",
    content: NL_THEN_MARKER,
    after: at(NL_THEN_MARKER, "Alpha beta gamma.\n"),
    expected: `Alpha beta gamma.\n${MARKER}\n\n${IMG}\n\nNext.\n`,
  },
  {
    name: "ATX heading with its own-line marker → after the marker",
    content: HEADING_MARKER,
    after: at(HEADING_MARKER, "Title"),
    expected: `# Title\n${MARKER}\n\n${IMG}\n\nBody.\n`,
  },
  {
    name: "fence with an own-line marker after its closing line → after the marker",
    content: FENCE_MARKER,
    after: at(FENCE_MARKER, "code"),
    expected: `\`\`\`\ncode\n\`\`\`\n${MARKER}\n\n${IMG}\n\nAfter.\n`,
  },
];

describe("planImageEmbed — placement (spec D5)", () => {
  it.each(OK_CASES)("$name", ({ content, after, expected }) => {
    const plan = planImageEmbed(content, { src: SRC, alt: ALT, ...(after !== undefined ? { after } : {}) });
    expect(plan).toEqual({ ok: true, content: expected });
    if (!plan.ok) return;
    expectInsertOnly(content, plan.content);
  });
});

describe("planImageEmbed — refusals: never a guessed position", () => {
  const cases: Array<{ name: string; content: string; after: { quote: string; spliceByteOffset: number } }> = [
    { name: "quote not in the document", content: PARA, after: { quote: "not here", spliceByteOffset: 0 } },
    {
      name: "quote edited since (only a partial span survives)",
      content: "Alpha beta gamma delta epsilon.\n",
      after: { quote: "Alpha beta gamma delta omega.", spliceByteOffset: 0 },
    },
    {
      name: "quote occurs only inside a marker comment",
      content: MARKED,
      after: { quote: "Priya", spliceByteOffset: MARKED.indexOf("Priya") },
    },
    { name: "empty quote", content: PARA, after: { quote: "", spliceByteOffset: 0 } },
    { name: "whitespace-only quote (present in the document)", content: PARA, after: { quote: "\n\n", spliceByteOffset: PARA.indexOf("\n\n") } },
    // Strict offset (F1): the quote must START exactly at spliceByteOffset.
    {
      name: "duplicate quote, offset one past the second copy's start",
      content: DUP,
      after: { quote: "Same words.", spliceByteOffset: DUP.lastIndexOf("Same words.") + 1 },
    },
    {
      name: "duplicate quote, offset one before the first copy's start",
      content: `x${DUP}`,
      after: { quote: "Same words.", spliceByteOffset: 0 },
    },
    {
      name: "duplicate quote, offset between the copies (never the nearest one)",
      content: DUP,
      after: { quote: "Same words.", spliceByteOffset: DUP.indexOf("Middle.") },
    },
    {
      name: "unique quote, offset off by one",
      content: PARA,
      after: { quote: "beta", spliceByteOffset: PARA.indexOf("beta") - 1 },
    },
    { name: "negative offset", content: PARA, after: { quote: "# T", spliceByteOffset: -1 } },
    { name: "fractional offset", content: PARA, after: { quote: "# T", spliceByteOffset: 0.5 } },
  ];
  it.each(cases)("$name → anchor_not_found", ({ content, after }) => {
    expect(planImageEmbed(content, { src: SRC, alt: ALT, after })).toEqual({
      ok: false,
      code: "anchor_not_found",
    });
  });
});

describe("planImageEmbed — the builder only ever emits an image link", () => {
  it("rejects a src that is not an images/ upload path", () => {
    for (const src of ["images/../x.png", "img/x.png", "images/X.png", "images/x.svg", "images/a b.png", "images/x.png)"]) {
      expect(isValidEmbedImageSrc(src)).toBe(false);
      expect(() => planImageEmbed("", { src, alt: ALT })).toThrow();
    }
    for (const src of ["images/img_1234.jpg", "images/a-b.c.webp", "images/x.gif", "images/x.png"]) {
      expect(isValidEmbedImageSrc(src)).toBe(true);
    }
  });

  it("rejects alt text that could escape the link or open HTML", () => {
    for (const alt of ["a]b", "a[b", "a\\b", "<!--", "a\nb", "a\rb", "a\u2028b", "x -->", "x".repeat(EMBED_IMAGE_ALT_MAX + 1)]) {
      expect(isValidEmbedImageAlt(alt)).toBe(false);
      expect(() => planImageEmbed("", { src: SRC, alt })).toThrow();
    }
    for (const alt of ["", "IMG_1234", "a photo, of things (2)", "x".repeat(EMBED_IMAGE_ALT_MAX)]) {
      expect(isValidEmbedImageAlt(alt)).toBe(true);
    }
  });
});

describe("embedAnchorStarts — the copies planImageEmbed would accept (verify r2)", () => {
  const Q = "The rollout starts Monday.";
  const envelope = `<!-- @draftmesh{"type":"comment","id":"c-1","author":"Raj","anchor":"${Q}"} -->`;

  it("skips the copy stored in a marker envelope and keeps the prose copy", () => {
    const doc = `Intro.\n\n${envelope}\n${Q}\n`;
    expect(embedAnchorStarts(doc, Q)).toEqual([doc.lastIndexOf(Q)]);
    for (const at of embedAnchorStarts(doc, Q)) {
      expect(planImageEmbed(doc, { src: SRC, alt: ALT, after: { quote: Q, spliceByteOffset: at } }).ok).toBe(true);
    }
    expect(
      planImageEmbed(doc, { src: SRC, alt: ALT, after: { quote: Q, spliceByteOffset: doc.indexOf(Q) } }).ok
    ).toBe(false);
  });

  it("counts a copy after a literal `<!--` in a code span — that is text, not a comment", () => {
    const doc = "Use `<!--` to open.\n\nSame.\n\nClose with `-->` here.\n\nSame.\n";
    expect(embedAnchorStarts(doc, "Same.")).toEqual([doc.indexOf("Same."), doc.lastIndexOf("Same.")]);
  });

  it("returns nothing for an empty or whitespace quote", () => {
    expect(embedAnchorStarts("  text  ", "")).toEqual([]);
    expect(embedAnchorStarts("  text  ", "  ")).toEqual([]);
  });
});
