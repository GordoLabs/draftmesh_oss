import { describe, expect, it } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import {
  groupKnowledgeDocs,
  isKnowledgeExpired,
  parseKnowledgeDocFacts,
  parseWorkspaceKnowledgeHint,
} from "../src/workspaces/knowledge-view";

const NOW = Date.parse("2026-10-04T00:00:00Z");
const docs: DocListItem[] = [
  { path: "metrics/revenue.md", knowledge: { type: "metric", status: "stable", staleAfter: "2026-10-05T00:00:00Z" } },
  { path: "metrics/legacy.md", knowledge: { type: "metric", status: "deprecated", staleAfter: "2026-10-04T00:00:00Z" } },
  { path: "dimensions/region.md", knowledge: { type: "dimension", status: "draft" } },
  { path: "index.md", knowledge: { type: "bundle" } },
  { path: "notes.md" },
];

describe("knowledge view helpers", () => {
  it("groups declared types and keeps untyped and reserved files under Other documents", () => {
    const groups = groupKnowledgeDocs(docs, { filter: "all", hideExpired: false, now: NOW });
    expect(groups.map((group) => [group.type, group.docs.map((doc) => doc.path)])).toEqual([
      ["dimension", ["dimensions/region.md"]],
      ["metric", ["metrics/legacy.md", "metrics/revenue.md"]],
      [null, ["index.md", "notes.md"]],
    ]);
  });

  it("uses explicit stable only and expires at the exact deadline", () => {
    expect(isKnowledgeExpired(docs[1]!.knowledge!, NOW - 1)).toBe(false);
    expect(isKnowledgeExpired(docs[1]!.knowledge!, NOW)).toBe(true);
    const stable = groupKnowledgeDocs(docs, { filter: "stable", hideExpired: true, now: NOW });
    expect(stable.flatMap((group) => group.docs.map((doc) => doc.path))).toEqual(["metrics/revenue.md"]);
  });

  it("parses optional enrichment permissively without inventing trust", () => {
    expect(parseKnowledgeDocFacts({ type: "metric", status: 4, staleAfter: "nope", verification: { count: "1", humanClaim: true } })).toEqual({ type: "metric" });
    expect(parseKnowledgeDocFacts({ type: " " })).toBeUndefined();
    expect(parseWorkspaceKnowledgeHint({ evidence: "declared", version: "0.2" })).toEqual({ evidence: "declared", version: "0.2" });
    expect(parseWorkspaceKnowledgeHint({ evidence: "certified" })).toBeUndefined();
  });
});
