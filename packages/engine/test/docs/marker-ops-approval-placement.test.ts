import { describe, expect, it } from "vitest";
import { commentEndAt, parseMarkers } from "@draftmesh/contracts";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  computeAddMarker,
  computeApproval,
  computePatchMarker,
} from "../../src/docs/marker-ops.js";
import { contentHash } from "../../src/docs/content-hash.js";
import {
  htmlNodeRanges,
  intersectSpans,
  markerSpans,
  rootBlockSpans,
  stripMarkers,
  stripSpansWithMap,
} from "../../src/docs/strip-markers.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, ApprovalBody } from "../../src/docs/doc-store.js";

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@example.test" },
  usedFallback: false,
};
const BOB: AuthorStamp = {
  marker: { author: "Bob", principalId: "01BOB", principalKind: "user" },
  commitAuthor: { name: "Bob", email: "bob@example.test" },
  usedFallback: false,
};
const ALICE_REF: PrincipalRef = { principalId: "01ALICE", name: "Alice" };
const APPROVE: ApprovalBody = { decision: "approved", baseVersionId: "v-base" };

function requestBody(assignedTo: PrincipalRef = ALICE_REF): AddMarkerBody {
  return {
    type: "approval_request",
    baseVersionId: "v-base",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: { note: "Please review" },
    assignedTo,
  };
}

type PlacementResult = {
  content: string;
  marker: Annotation;
};

function addRequest(content: string, path = "plan.md"): PlacementResult {
  const result = computeAddMarker(content, requestBody(), BOB, path);
  if (!result.ok) throw new Error(`request failed: ${result.code}: ${result.detail ?? ""}`);
  return { content: result.newContent, marker: result.marker };
}

function addApproval(content: string, path = "plan.md"): PlacementResult {
  const result = computeApproval(content, path, APPROVE, ALICE);
  if (!result.ok) throw new Error(`approval failed: ${result.code}: ${result.detail ?? ""}`);
  const marker = result.approvals.find((candidate) => candidate.id === result.markerId);
  if (marker === undefined) throw new Error("approval marker did not parse back");
  return { content: result.newContent, marker };
}

const PRODUCERS = [
  ["approval request", addRequest],
  ["approval decision", addApproval],
] as const;

function isDraftMeshRootMarker(content: string, start: number, end: number): boolean {
  return content.slice(start, end).startsWith("<!-- @draftmesh{");
}

/** Root AST normalized away from offsets and DraftMesh's own HTML nodes. */
function normalizedVisibleRootAst(content: string): Array<{ type: string; source: string }> {
  return rootBlockSpans(content)
    .filter(
      (block) =>
        block.type !== "html" || !isDraftMeshRootMarker(content, block.start, block.end),
    )
    .map((block) => ({ type: block.type, source: content.slice(block.start, block.end) }));
}

function expectSafePlacement(source: string, result: PlacementResult): void {
  expect(stripMarkers(result.content)).toBe(source);
  expect(contentHash(result.content)).toBe(contentHash(source));
  expect(normalizedVisibleRootAst(result.content)).toEqual(normalizedVisibleRootAst(source));

  const end = commentEndAt(result.content, result.marker.spliceByteOffset);
  expect(end).not.toBe(-1);
  expect(rootBlockSpans(result.content)).toContainEqual({
    type: "html",
    start: result.marker.spliceByteOffset,
    end,
  });
}

/** The web render strip expressed entirely through its engine-owned pieces. */
function rendererAst(content: string): ReturnType<typeof fromMarkdown> {
  const hiddenMarkers = intersectSpans(markerSpans(content), htmlNodeRanges(content));
  const stripped = stripSpansWithMap(content, hiddenMarkers).text;
  return fromMarkdown(stripped, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

describe("approval-safe Markdown placement", () => {
  const fixtures = [
    ["empty", ""],
    ["plain with final LF", "plain\n"],
    ["plain without final LF", "plain"],
    ["BOM heading without final LF", "\uFEFF# Heading"],
    ["BOM heading with final LF", "\uFEFF# Heading\n"],
    ["heading", "# Heading\n"],
    ["open fence", "```ts\nconst n = 1;\n"],
    ["closed fence without final LF", "Before\n\n```ts\nconst n = 1;\n```"],
    ["backslash continuation", "line ending in a backslash\\\n"],
    ["unclosed backtick", "A `code span that never closes\n"],
    ["table", "| A | B |\n| - | - |\n| α | β |"],
    ["list", "- one\n- two"],
    ["link and unicode", "Read [café](https://example.test/雪)"],
    ["CRLF", "# Heading\r\n\r\nBody\r\n"],
    ["frontmatter plus body", "---\ntitle: Safe\n---\nBody"],
    ["BOM frontmatter plus body", "\uFEFF---\ntitle: Safe\n---\n# Body"],
    ["BOM empty frontmatter plus body", "\uFEFF---\n---\n# Body"],
    ["BOM empty frontmatter plus whitespace body", "\uFEFF---\n---\n   "],
    ["empty frontmatter plus body", "---\n---\n# Body"],
    ["empty frontmatter plus whitespace body", "---\n---\n   "],
    ["empty frontmatter body ending in later fence", "---\n---\na\n---"],
    ["frontmatter plus whitespace body", "---\ntitle: Safe\n---\n  "],
    ["frontmatter body ending in a later fence", "---\ntitle: Safe\n---\nBody\n\n---"],
    ["spaces only", "   "],
    ["blank lines", "\n\n"],
  ] as const;

  for (const [producerName, produce] of PRODUCERS) {
    describe(producerName, () => {
      for (const [fixtureName, source] of fixtures) {
        it(`writes a standalone top-level annotation for ${fixtureName}`, () => {
          expectSafePlacement(source, produce(source));
        });
      }

      it("keeps the legacy append behavior for HTML", () => {
        const noLf = produce("<main>hello</main>", "page.html");
        expect(noLf.content.startsWith("<main>hello</main><!-- @draftmesh{")).toBe(true);
        expect(noLf.content.endsWith("-->")).toBe(true);

        const withLf = produce("<main>hello</main>\n", "page.html");
        expect(withLf.content.startsWith("<main>hello</main>\n<!-- @draftmesh{")).toBe(true);
        expect(withLf.content.endsWith("-->\n")).toBe(true);
      });
    });
  }

  it("keeps safe EOF placement when the appended marker parses as its own HTML block", () => {
    const source = "# Heading\n";
    for (const [, produce] of PRODUCERS) {
      const result = produce(source);
      expect(result.marker.spliceByteOffset).toBe(source.length);
      expectSafePlacement(source, result);
    }
  });

  it("falls back before the last root block when Markdown EOF absorbs the marker", () => {
    const source = "Intro\n\n```ts\nconst n = 1;\n";
    const lastBlockStart = source.indexOf("```ts");
    for (const [, produce] of PRODUCERS) {
      const result = produce(source);
      expect(result.marker.spliceByteOffset).toBe(lastBlockStart);
      expectSafePlacement(source, result);
    }
  });

  it("rewinds an indented root node start to its existing column-zero line", () => {
    const source = "Intro\n\n   trailing paragraph";
    const lastLineStart = source.indexOf("   trailing");
    for (const [, produce] of PRODUCERS) {
      const result = produce(source);
      expect(result.marker.spliceByteOffset).toBe(lastLineStart);
      expectSafePlacement(source, result);
    }
  });

  it("refuses frontmatter-only Markdown without a final newline and explains the repair", () => {
    for (const source of [
      "---\ntitle: Safe\n---",
      "---\n---",
      "\uFEFF---\n---",
    ]) {
      const request = computeAddMarker(source, requestBody(), BOB, "plan.md");
      expect(request.ok).toBe(false);
      if (!request.ok) {
        expect(request.code).toBe("bad_request");
        expect(request.detail).toMatch(/final newline/i);
      }

      const approval = computeApproval(source, "plan.md", APPROVE, ALICE);
      expect(approval.ok).toBe(false);
      if (!approval.ok) {
        expect(approval.code).toBe("bad_request");
        expect(approval.detail).toMatch(/final newline/i);
      }
    }
  });

  it("accepts frontmatter-only Markdown once its closing fence has a newline", () => {
    const source = "---\ntitle: Safe\n---\n";
    for (const [, produce] of PRODUCERS) expectSafePlacement(source, produce(source));
  });

  it("keeps a leading BOM first and the following heading visible to the render parser", () => {
    for (const source of ["\uFEFF# Hi", "\uFEFF# Hi\n"]) {
      for (const [, produce] of PRODUCERS) {
        const result = produce(source);
        expect(result.content.charCodeAt(0)).toBe(0xfeff);
        expectSafePlacement(source, result);
        const visible = rendererAst(result.content).children;
        expect(visible.some((node) => node.type === "heading")).toBe(true);
        expect(visible.some((node) => node.type === "paragraph")).toBe(false);
      }
    }
  });
});

describe("approval-safe placement lifecycle", () => {
  it("keeps repeated requests, request mutations, resolution, supersession, and a later comment safe", () => {
    const source = "Intro\n\n```ts\nconst n = 1;\n```";
    const first = addRequest(source);
    expectSafePlacement(source, first);
    const second = addRequest(first.content);
    expect(stripMarkers(second.content)).toBe(source);

    const replied = computePatchMarker(
      second.content,
      first.marker.id,
      { baseVersionId: "v-base", addReply: { text: "Reviewing now" } },
      ALICE,
      "plan.md",
    );
    if (!replied.ok || replied.kind !== "write") throw new Error("reply failed");
    expect(stripMarkers(replied.newContent)).toBe(source);

    const resolved = computePatchMarker(
      replied.newContent,
      first.marker.id,
      { baseVersionId: "v-base", status: "resolved" },
      ALICE,
      "plan.md",
    );
    if (!resolved.ok || resolved.kind !== "write") throw new Error("status failed");
    const reopened = computePatchMarker(
      resolved.newContent,
      first.marker.id,
      { baseVersionId: "v-base", status: "open" },
      ALICE,
      "plan.md",
    );
    if (!reopened.ok || reopened.kind !== "write") throw new Error("reopen failed");

    const approved = computeApproval(reopened.newContent, "plan.md", APPROVE, ALICE);
    if (!approved.ok) throw new Error(`approval failed: ${approved.code}`);
    expect(approved.resolvedRequestIds.sort()).toEqual(
      [first.marker.id, second.marker.id].sort(),
    );
    expect(stripMarkers(approved.newContent)).toBe(source);

    const changed = computeApproval(
      approved.newContent,
      "plan.md",
      { decision: "changes_requested", baseVersionId: "v-base" },
      ALICE,
    );
    if (!changed.ok) throw new Error(`second approval failed: ${changed.code}`);
    expect(changed.markerId).toBe(approved.markerId);
    expect(stripMarkers(changed.newContent)).toBe(source);

    const comment = computeAddMarker(
      changed.newContent,
      {
        type: "comment",
        baseVersionId: "v-base",
        anchor: { quote: "Intro", spliceByteOffset: "Intro".length },
        payload: { text: "Later context" },
      },
      BOB,
      "plan.md",
    );
    if (!comment.ok) throw new Error(`comment failed: ${comment.code}`);
    expect(stripMarkers(comment.newContent)).toBe(source);
    expect(contentHash(comment.newContent)).toBe(contentHash(source));

    const parsed = parseMarkers(comment.newContent);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations.filter((marker) => marker.type === "approval_request")).toHaveLength(2);
    expect(parsed.annotations.filter((marker) => marker.type === "approval")).toHaveLength(1);
    for (const marker of parsed.annotations.filter(
      (candidate) => candidate.type === "approval" || candidate.type === "approval_request",
    )) {
      const end = commentEndAt(comment.newContent, marker.spliceByteOffset);
      expect(rootBlockSpans(comment.newContent)).toContainEqual({
        type: "html",
        start: marker.spliceByteOffset,
        end,
      });
    }
  });
});

describe("approval-safe placement generated invariants", () => {
  const prefixes = ["", "# Title\n\n", "---\ntitle: Generated\n---\n"];
  const endings = [
    "plain",
    "plain\n",
    "```js\nconst value = `雪`;\n",
    "```js\nconst value = `雪`;\n```",
    "| A | B |\n| - | - |\n| x | y |",
    "- first\n- second",
    "escaped\\\n",
    "[café](https://example.test/雪)",
  ];

  it("preserves bytes, hash, and root structure across a bounded cross-product", () => {
    let exercised = 0;
    for (const prefix of prefixes) {
      for (const ending of endings) {
        const source = `${prefix}${ending}`;
        for (const [, produce] of PRODUCERS) {
          expectSafePlacement(source, produce(source));
          exercised += 1;
        }
      }
    }
    expect(exercised).toBe(48);
  });
});
