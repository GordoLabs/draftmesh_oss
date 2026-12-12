import { describe, expect, it } from "vitest";
import {
  isExactOffsetDateTime,
  KNOWLEDGE_FRONTMATTER_MAX_BYTES,
  parseKnowledgeFrontmatter,
  readKnowledgeFrontmatter,
} from "../src/docs/knowledge-frontmatter.js";

describe("knowledge frontmatter", () => {
  it("reads block and flow forms without normalizing producer declarations", () => {
    expect(
      readKnowledgeFrontmatter(`---
type: metric
status: experimental
stale_after: 2027-01-02T03:04:05+05:30
verified:
  - { by: "human:reviewer-1", at: 2026-10-04T00:00:00Z }
  - by: pipeline:quality
    at: 2026-10-04T01:00:00-04:00
---
# Revenue
`)
    ).toEqual({
      knowledge: {
        type: "metric",
        status: "experimental",
        staleAfter: "2027-01-02T03:04:05+05:30",
        verification: { count: 2, humanClaim: true },
      },
    });

    expect(
      readKnowledgeFrontmatter(`---
type: dimension
verified: { by: pipeline:test, at: 2026-10-04T00:00:00Z }
---
body
`)
    ).toEqual({
      knowledge: { type: "dimension", verification: { count: 1, humanClaim: false } },
    });
  });

  it("keeps explicit empty verification distinct from an absent or malformed declaration", () => {
    expect(parseKnowledgeFrontmatter("type: metric\nverified: []\n").knowledge).toEqual({
      type: "metric",
      verification: { count: 0, humanClaim: false },
    });
    expect(parseKnowledgeFrontmatter("type: metric\n").knowledge).toEqual({ type: "metric" });
    expect(
      parseKnowledgeFrontmatter(`type: metric
verified:
  - { by: human:alice, at: 2026-10-04T00:00:00Z }
  - { by: pipeline:test }
`).knowledge
    ).toEqual({ type: "metric" });
    expect(
      parseKnowledgeFrontmatter("type: metric\nverified: { by: 'human:', at: 2026-10-04T00:00:00Z }\n").knowledge
    ).toEqual({ type: "metric", verification: { count: 1, humanClaim: false } });
    expect(
      parseKnowledgeFrontmatter("type: metric\nverified: { by: 'human:   ', at: 2026-10-04T00:00:00Z }\n").knowledge
    ).toEqual({ type: "metric", verification: { count: 1, humanClaim: false } });
  });

  it("requires string, bounded, control-free identity fields and a quoted version number", () => {
    expect(parseKnowledgeFrontmatter("type: 12\nstatus: stable\n")).toEqual({});
    expect(parseKnowledgeFrontmatter(`type: ${"x".repeat(161)}\n`).knowledge).toBeUndefined();
    expect(parseKnowledgeFrontmatter('type: "bad\\u0000type"\n').knowledge).toBeUndefined();
    expect(parseKnowledgeFrontmatter("okf_version: 0.2\n").okfVersion).toBeUndefined();
    expect(parseKnowledgeFrontmatter('okf_version: "0.2"\n').okfVersion).toBe("0.2");
  });

  it("accepts only calendar-valid datetimes carrying an explicit offset", () => {
    expect(isExactOffsetDateTime("2024-02-29T23:59:59.123Z")).toBe(true);
    expect(isExactOffsetDateTime("2026-10-04T00:00:00-04:00")).toBe(true);
    expect(isExactOffsetDateTime("2025-02-29T00:00:00Z")).toBe(false);
    expect(isExactOffsetDateTime("2026-13-01T00:00:00Z")).toBe(false);
    expect(isExactOffsetDateTime("2026-10-04T24:00:00Z")).toBe(false);
    expect(isExactOffsetDateTime("2026-10-04T00:00:00")).toBe(false);
    expect(isExactOffsetDateTime("2026-10-04")).toBe(false);

    expect(parseKnowledgeFrontmatter("type: metric\nstale_after: 2025-02-29T00:00:00Z\n").knowledge).toEqual({
      type: "metric",
    });
  });

  it("fails the optional extraction closed for duplicates, aliases, tags and malformed YAML", () => {
    expect(parseKnowledgeFrontmatter("type: metric\ntype: dimension\n")).toEqual({});
    expect(parseKnowledgeFrontmatter("type: &kind metric\nstatus: *kind\n")).toEqual({});
    expect(parseKnowledgeFrontmatter("type: !producer metric\n")).toEqual({});
    expect(parseKnowledgeFrontmatter("type: [unterminated\n")).toEqual({});
  });

  it("enforces byte, depth, node and verification-event bounds", () => {
    const oversized = `---\ntype: metric\nnote: ${"é".repeat(KNOWLEDGE_FRONTMATTER_MAX_BYTES)}\n---\n`;
    expect(readKnowledgeFrontmatter(oversized)).toEqual({});

    let nested = "leaf";
    for (let i = 0; i < 18; i += 1) nested = `[${nested}]`;
    expect(parseKnowledgeFrontmatter(`type: metric\nextra: ${nested}\n`)).toEqual({});

    expect(parseKnowledgeFrontmatter(`type: metric\nextra: [${Array.from({ length: 2_100 }, () => "x").join(",")}]\n`)).toEqual({});
    const events = Array.from(
      { length: 129 },
      (_, i) => `  - { by: pipeline:${i}, at: 2026-10-04T00:00:00Z }`
    ).join("\n");
    expect(parseKnowledgeFrontmatter(`type: metric\nverified:\n${events}\n`).knowledge).toEqual({ type: "metric" });
  });
});
