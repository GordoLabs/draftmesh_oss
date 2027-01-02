/**
 * Workspace search (SEARCH-001 Phase A): fuzzy path scoring, AND-term text
 * matching, snippet/offset reporting, and the sweep's contract with the store
 * it drives — name mode never reads, an unreadable doc is skipped rather than
 * fatal, ranking is global across pages, and bad input is a bad_request.
 */
import { describe, it, expect } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { getCount } from "@draftmesh/platform/obs/metrics";
import {
  buildSnippet,
  findTextMatches,
  scoreFuzzyName,
  searchDocs,
  type SearchSweepSource,
  type SemanticSearchQuery,
} from "../src/docs/search.js";
import type { DocPageQuery, DocResult, ReadResult } from "../src/docs/doc-store.js";

// ---------------------------------------------------------------------------
// Fake store source (same shape the marker sweep drives: list + read only)
// ---------------------------------------------------------------------------

interface FakeSource {
  source: SearchSweepSource;
  /** Every path read(), in order — the spy behind the "name never reads" test. */
  reads: string[];
}

function makeSource(
  docs: Record<string, string>,
  opts: { unreadable?: string[]; pageSize?: number } = {}
): FakeSource {
  const paths = Object.keys(docs);
  const reads: string[] = [];
  const source: SearchSweepSource = {
    async list(query: DocPageQuery): Promise<DocResult<DocListPage>> {
      const start = query.cursor === null ? 0 : Number(query.cursor);
      const size = opts.pageSize ?? query.pageSize;
      const slice = paths.slice(start, start + size);
      const next = start + size < paths.length ? String(start + size) : null;
      return { ok: true, value: { docs: slice.map((path) => ({ path })), nextCursor: next } };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      reads.push(path);
      if (opts.unreadable?.includes(path) === true) {
        return { ok: false, error: { code: "payload_too_large", limitMb: 5 } };
      }
      return {
        ok: true,
        value: {
          encoding: "text",
          path,
          content: docs[path] as string,
          markers: [],
          degradedCount: 0,
          duplicateIdCount: 0,
          versionId: "v1",
          contentHash: "h",
        },
      };
    },
  };
  return { source, reads };
}

/**
 * A canonical serialized comment marker with `body` as its comment text — the
 * shape `serializeMarker` writes into the document, so search sees exactly what
 * a real annotated document contains.
 */
function marker(body: string): string {
  const envelope = {
    type: "comment",
    id: `m-${body.length}`,
    author: "Reviewer Name",
    status: "open",
    payload: { text: body },
  };
  return `<!-- @draftmesh${JSON.stringify(envelope)} -->`;
}

const MARKER_ROLLOUT = marker("the rollout is risky");

function expectOk<T>(result: DocResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.detail ?? ""}`);
  return result.value;
}

// ---------------------------------------------------------------------------
// scoreFuzzyName
// ---------------------------------------------------------------------------

describe("scoreFuzzyName", () => {
  it("returns null when the query is not a subsequence of the path", () => {
    expect(scoreFuzzyName("docs/README.md", "zzz")).toBeNull();
    expect(scoreFuzzyName("docs/README.md", "emdaer")).toBeNull();
  });

  it("scores any match strictly above zero, so null is the only no-match signal", () => {
    const score = scoreFuzzyName("release/deploy-manifest.md", "readme");
    expect(score).not.toBeNull();
    expect(score as number).toBeGreaterThan(0);
    expect(score as number).toBeLessThanOrEqual(1);
  });

  it("ranks a tight basename hit above a scattered match", () => {
    const tight = scoreFuzzyName("docs/README.md", "readme") as number;
    const scattered = scoreFuzzyName("release/deploy-manifest.md", "readme") as number;
    expect(tight).toBeGreaterThan(scattered);
  });

  it("ranks a basename hit above the same run in a parent directory", () => {
    const inBasename = scoreFuzzyName("notes/guide.md", "guide") as number;
    const inDirectory = scoreFuzzyName("guide/notes.md", "guide") as number;
    expect(inBasename).toBeGreaterThan(inDirectory);
  });

  it("rewards a segment-start match over the same run mid-word", () => {
    const atSegmentStart = scoreFuzzyName("notes/api-doc.md", "doc") as number;
    const midWord = scoreFuzzyName("notes/apidoc.md", "doc") as number;
    expect(atSegmentStart).toBeGreaterThan(midWord);
  });

  it("is case-insensitive and ignores whitespace in the query", () => {
    expect(scoreFuzzyName("Docs/API.md", "docs api")).toEqual(scoreFuzzyName("docs/api.md", "docsapi"));
  });
});

// ---------------------------------------------------------------------------
// findTextMatches
// ---------------------------------------------------------------------------

describe("findTextMatches", () => {
  it("reports every non-overlapping occurrence, case-insensitively", () => {
    expect(findTextMatches("Hello world. hello again.", "hello")).toEqual([{ offset: 0 }, { offset: 13 }]);
    expect(findTextMatches("aaaa", "aa")).toEqual([{ offset: 0 }, { offset: 2 }]);
  });

  it("ANDs multi-word queries — a missing term means no match at all", () => {
    expect(findTextMatches("alpha beta", "alpha gamma")).toEqual([]);
    expect(findTextMatches("alpha beta", "alpha beta")).not.toEqual([]);
  });

  it("reports offsets of the FIRST term when all terms are present", () => {
    // "beta" occurs at 6 and 22; "alpha" is present, so the AND holds.
    const content = "alpha beta gamma delta beta";
    expect(findTextMatches(content, "beta alpha")).toEqual([{ offset: 6 }, { offset: 23 }]);
  });

  it("returns nothing for an all-whitespace query", () => {
    expect(findTextMatches("alpha", "   ")).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Marker spans are DraftMesh bookkeeping, not document prose. A marker body
  // carries comment text, replies, quotes and author names — matching it would
  // satisfy the AND gate with words the prose never says, inflate matchCount,
  // and anchor a snippet/offset inside a span the reveal renders as a widget.
  // -------------------------------------------------------------------------

  it("does not match text that exists only inside a DraftMesh marker", () => {
    const content = `The widget ships on Friday.${MARKER_ROLLOUT}`;
    expect(findTextMatches(content, "rollout")).toEqual([]);
  });

  it("does not let a marker-only term satisfy the multi-word AND gate", () => {
    const content = `The widget ships on Friday.${MARKER_ROLLOUT}`;
    expect(findTextMatches(content, "widget rollout")).toEqual([]);
  });

  it("does not count marker occurrences toward matchCount", () => {
    const prose = "The widget ships on Friday.";
    const noisy = `${prose}${marker("widget widget widget")}`;
    expect(findTextMatches(noisy, "widget")).toEqual(findTextMatches(prose, "widget"));
  });

  it("keeps offsets in raw content coordinates when a marker precedes the match", () => {
    const content = `${MARKER_ROLLOUT}\n\nThe widget ships on Friday.`;
    const matches = findTextMatches(content, "widget");
    expect(matches).toHaveLength(1);
    const offset = (matches[0] as { offset: number }).offset;
    expect(offset).toBe(content.indexOf("widget"));
    expect(content.slice(offset, offset + 6)).toBe("widget");
  });

  it("excludes legacy-token markers too, not just the canonical form", () => {
    const legacy = "<!-- DRAFTMESH_QUESTION: {\"text\":\"is the rollout risky?\"} -->";
    const content = `The widget ships on Friday.${legacy}`;
    expect(findTextMatches(content, "rollout")).toEqual([]);
    expect(findTextMatches(content, "widget rollout")).toEqual([]);
  });

  it("still matches prose inside an ORDINARY html comment", () => {
    // Only DraftMesh-shaped spans are excluded. A human `<!-- … -->` note is
    // prose the author wrote — excluding every comment region would silently
    // make it unsearchable.
    const content = "Intro.\n\n<!-- reminder: the rollout is risky -->\n";
    const matches = findTextMatches(content, "rollout");
    expect(matches).toHaveLength(1);
    expect((matches[0] as { offset: number }).offset).toBe(content.indexOf("rollout"));
  });

  it("does not let a term match across a marker boundary", () => {
    const content = `wid${marker("x")}get`;
    expect(findTextMatches(content, "widget")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// buildSnippet
// ---------------------------------------------------------------------------

const PROSE =
  "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike " +
  "november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu";

describe("buildSnippet", () => {
  it("keeps the match and stays around the target length", () => {
    const offset = PROSE.indexOf("november");
    const snippet = buildSnippet(PROSE, offset);
    expect(snippet).toContain("november");
    expect(snippet.length).toBeLessThanOrEqual(160);
    expect(snippet.length).toBeGreaterThan(80);
  });

  it("trims to word boundaries — every snippet word is a whole document word", () => {
    const offset = PROSE.indexOf("november");
    const snippet = buildSnippet(PROSE, offset);
    const words = new Set(PROSE.split(" "));
    for (const word of snippet.split(" ")) {
      expect(words.has(word)).toBe(true);
    }
  });

  it("collapses newlines and runs of whitespace to single spaces", () => {
    const content = "# Heading\n\nsome    prose about widgets\n\nmore lines\n";
    const snippet = buildSnippet(content, content.indexOf("widgets"));
    expect(snippet).toBe("# Heading some prose about widgets more lines");
  });

  it("keeps the match when the window has no whitespace to trim to", () => {
    // Minified .html, a long URL, a base64 data URI: word-boundary trimming
    // must not be allowed to eat the match and return "".
    const dense = `${"x".repeat(300)}widget${"x".repeat(300)}`;
    const snippet = buildSnippet(dense, 300);
    expect(snippet).toContain("widget");
  });

  it("keeps the match when only one side has whitespace", () => {
    const leadingOnly = `intro text ${"x".repeat(200)}widget${"x".repeat(200)}`;
    expect(buildSnippet(leadingOnly, leadingOnly.indexOf("widget"))).toContain("widget");
    const trailingOnly = `${"x".repeat(200)}widget${"x".repeat(200)} trailing text`;
    expect(buildSnippet(trailingOnly, trailingOnly.indexOf("widget"))).toContain("widget");
  });

  it("clamps a match near the start or end of the document", () => {
    expect(buildSnippet(PROSE, 0)).toContain("alpha");
    expect(buildSnippet(PROSE, PROSE.length - 1)).toContain("zulu");
  });

  // Issue #208 part D. The ⌘K palette showed
  //   "… Two agents write the same file in the same minute. <!--"
  // because the window is cut at fixed character counts and can hold a whole
  // envelope OR either clipped half of one.
  describe("never emits marker bytes (issue #208 part D)", () => {
    const M = marker("this note must not be shown in a result row");

    it("removes a complete comment sitting mid-window, without fusing the prose either side", () => {
      // A short bare comment, so the whole span AND the prose on both sides fit
      // in one 160-char window. buildSnippet's strip is byte-shaped rather than
      // parser-driven (see its doc comment), so any `<!-- … -->` goes.
      const content =
        "Two agents write the same file in the same minute. <!-- reviewer note --> Risks are listed below.";
      const snippet = buildSnippet(content, content.indexOf("minute"));
      expect(snippet).toContain("in the same minute.");
      expect(snippet).toContain("Risks are listed below.");
      expect(snippet).not.toContain("<!--");
      expect(snippet).not.toContain("-->");
      expect(snippet).not.toContain("reviewer note");
      // The words either side must not fuse into "minute.Risks".
      expect(snippet).toContain("minute. Risks");
    });

    it("removes a whole @draftmesh envelope the window happens to contain", () => {
      const short = marker("n");
      const content = `Prose before. ${short} Prose after the note.`;
      const snippet = buildSnippet(content, content.indexOf("after"));
      expect(snippet).toContain("Prose after the note.");
      expect(snippet).not.toContain("@draftmesh");
      expect(snippet).not.toContain("-->");
      expect(snippet).not.toContain("Reviewer Name");
    });

    it("removes a fragment clipped at the window START (only the tail survives)", () => {
      // The marker begins far enough before the match that the 40-char lead cuts
      // through it, leaving a headless "…} -->" at the front of the window.
      const content = `Intro prose. ${M}Risks section body that continues well past the window edge with plenty of ordinary words.`;
      const offset = content.indexOf("continues");
      const raw = content.slice(Math.max(0, offset - 40), Math.max(0, offset - 40) + 160);
      expect(raw).toContain("-->"); // the window really is clipped mid-envelope
      expect(raw).not.toContain("<!--");

      const snippet = buildSnippet(content, offset);
      expect(snippet).toContain("continues");
      expect(snippet).not.toContain("-->");
      expect(snippet).not.toContain("@draftmesh");
    });

    it("removes a fragment clipped at the window END (only the head survives)", () => {
      const content = `Risks section body that runs on for a while with ordinary words before the note. ${M} tail`;
      const offset = content.indexOf("Risks");
      const raw = content.slice(0, 160);
      expect(raw).toContain("<!--"); // the window really is clipped mid-envelope
      expect(raw).not.toContain("-->");

      const snippet = buildSnippet(content, offset);
      expect(snippet).toContain("Risks section body");
      expect(snippet).not.toContain("<!--");
      expect(snippet).not.toContain("@draftmesh");
    });

    // The clipped cases above are decided from the WHOLE document, never
    // guessed from the fragment. A guess ("drop everything before the first
    // `-->`") passes those two tests and silently eats prose here.
    it("leaves a literal `-->` in prose alone, match and all", () => {
      const content = "The pipeline goes source --> parse --> render and then stops.";
      const snippet = buildSnippet(content, content.indexOf("source"));
      expect(snippet).toBe(content);
      expect(snippet).toContain("source"); // the invariant: the match survives
    });

    it("leaves a literal `<!--` in prose alone when nothing ever closes it", () => {
      const content = "Grep the raw markdown for <!-- to find every envelope by hand.";
      const snippet = buildSnippet(content, content.indexOf("Grep"));
      expect(snippet).toBe(content);
    });

    // The harder half of the same hazard: the prose `<!--` DOES have a later
    // `-->` somewhere. `findCommentRegions` pairs them, so a rule driven by
    // comment regions alone declares every byte between the two a marker and
    // blanks the prose — and the match with it. Only bytes markdown itself
    // would have parsed as html are marker bytes.
    it("leaves a `<!--` written as prose alone even when a later `-->` closes it", () => {
      const content =
        "Use a `<!--` to open a comment. Then keep writing prose here for a while. " +
        "Close with `-->` at the end.";
      const snippet = buildSnippet(content, content.indexOf("keep writing prose"));
      expect(snippet).toBe(content);
      expect(snippet).toContain("keep writing prose"); // the invariant: the match survives
    });

    // The shape the project's own corpus has (`acceptance/acceptance_comments.md`):
    // a `<!--` inside an inline code span, and then a REAL envelope further
    // down. Region pairing hands the code span the real envelope's `-->` — one
    // false region spanning both, whose middle is ordinary procedure text. The
    // real envelope is an html node; the code span is not, so intersecting
    // recovers exactly the envelope and leaves the prose.
    it("removes the real envelope but keeps the prose a code-span `<!--` falsely paired with", () => {
      const content =
        "Type `<!--` in Code view. Comments are overlay-rendered as a chip, so " +
        "marker bytes never appear as body text. " +
        `${marker("private reviewer note")} Return to Viewing mode when you are done.`;
      const snippet = buildSnippet(content, content.indexOf("overlay-rendered as a chip"));
      expect(snippet).toContain("overlay-rendered as a chip"); // the match survives
      expect(snippet).toContain("marker bytes never appear as body text");
      expect(snippet).toContain("Type `<!--` in Code view"); // the code span survives verbatim
      expect(snippet).not.toContain("@draftmesh"); // the real envelope still goes
      expect(snippet).not.toContain("private reviewer note");
      expect(snippet).not.toContain("-->");
    });

    // The other over-removal class the render path was narrowed against: a
    // complete envelope shown as an EXAMPLE in a fenced code block is visible
    // text, not a marker, so a result row must still show it.
    it("keeps a whole envelope that a fenced code block shows as an example", () => {
      const content = [
        "The canonical envelope looks like this:",
        "",
        "```markdown",
        marker("example note"),
        "```",
        "",
        "Any other editor degrades it to an ordinary comment.",
      ].join("\n");
      const snippet = buildSnippet(content, content.indexOf("canonical"));
      expect(snippet).toContain("@draftmesh"); // the example is prose here
      expect(snippet).toContain("The canonical envelope looks like this:");
    });

    it("yields an empty snippet rather than marker bytes when the window is nothing else", () => {
      // The amended invariant: the snippet contains the match EXCEPT when the
      // match itself sits inside marker bytes.
      const content = marker("Reviewer Name wrote a very long private note here");
      const snippet = buildSnippet(content, content.indexOf("draftmesh"));
      expect(snippet).toBe("");
    });
  });
});

// ---------------------------------------------------------------------------
// searchDocs — validation
// ---------------------------------------------------------------------------

describe("searchDocs validation", () => {
  const { source } = makeSource({ "a.md": "alpha" });

  it("rejects an empty or whitespace-only query as bad_request", async () => {
    for (const query of ["", "   ", "\n\t"]) {
      const result = await searchDocs(source, { query, mode: "text" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("bad_request");
    }
  });

  it("rejects a query longer than 512 characters", async () => {
    const result = await searchDocs(source, { query: "a".repeat(513), mode: "name" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("bad_request");
  });

  it("accepts a 512-character query", async () => {
    const result = await searchDocs(source, { query: "a".repeat(512), mode: "name" });
    expect(result.ok).toBe(true);
  });

  it("rejects a limit outside 1..200 or a non-integer limit", async () => {
    for (const limit of [0, -1, 201, 1.5]) {
      const result = await searchDocs(source, { query: "alpha", mode: "text", limit });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("bad_request");
    }
  });

  it("accepts the boundary limits", async () => {
    expect((await searchDocs(source, { query: "alpha", mode: "text", limit: 1 })).ok).toBe(true);
    expect((await searchDocs(source, { query: "alpha", mode: "text", limit: 200 })).ok).toBe(true);
  });

  it("rejects an unknown mode", async () => {
    const result = await searchDocs(source, { query: "alpha", mode: "sideways" as never });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("bad_request");
  });
});

// ---------------------------------------------------------------------------
// searchDocs — name mode
// ---------------------------------------------------------------------------

describe("searchDocs name mode", () => {
  it("never reads a document", async () => {
    const { source, reads } = makeSource({
      "docs/README.md": "unreadable-in-this-test",
      "src/index.ts": "also never read",
    });
    const page = expectOk(await searchDocs(source, { query: "readme", mode: "name" }));
    expect(reads).toEqual([]);
    expect(page.mode).toBe("name");
    expect(page.hits.map((h) => h.path)).toEqual(["docs/README.md"]);
  });

  it("omits snippet/offset/matchCount, which only content matching can produce", async () => {
    const { source } = makeSource({ "docs/README.md": "body" });
    const page = expectOk(await searchDocs(source, { query: "readme", mode: "name" }));
    const hit = page.hits[0] as { snippet?: string; offset?: number; matchCount?: number };
    expect(hit.snippet).toBeUndefined();
    expect(hit.offset).toBeUndefined();
    expect(hit.matchCount).toBeUndefined();
  });

  it("ranks globally across list pages, best score first", async () => {
    const { source } = makeSource(
      {
        "release/deploy-manifest.md": "x",
        "docs/README.md": "x",
        "reference/adam-emerson.md": "x",
      },
      { pageSize: 1 }
    );
    const page = expectOk(await searchDocs(source, { query: "readme", mode: "name" }));
    expect(page.hits[0]?.path).toBe("docs/README.md");
    expect(page.hits.length).toBeGreaterThan(1);
    for (let i = 1; i < page.hits.length; i += 1) {
      expect((page.hits[i - 1] as { score: number }).score).toBeGreaterThanOrEqual(
        (page.hits[i] as { score: number }).score
      );
    }
  });

  it("breaks score ties by path ascending", async () => {
    const { source } = makeSource({ "z/notes.md": "x", "a/notes.md": "x" });
    const page = expectOk(await searchDocs(source, { query: "notes", mode: "name" }));
    expect(page.hits.map((h) => h.path)).toEqual(["a/notes.md", "z/notes.md"]);
  });
});

// ---------------------------------------------------------------------------
// searchDocs — text mode
// ---------------------------------------------------------------------------

describe("searchDocs text mode", () => {
  it("reports the first-term offset into the exact content read() returned", async () => {
    const content = "# Title\n\nThe widget pipeline is fine. Another widget here.\n";
    const { source } = makeSource({ "a.md": content });
    const page = expectOk(await searchDocs(source, { query: "widget", mode: "text" }));
    const hit = page.hits[0] as { offset: number; matchCount: number; snippet: string };
    expect(hit.offset).toBe(content.indexOf("widget"));
    expect(content.slice(hit.offset, hit.offset + 6)).toBe("widget");
    expect(hit.matchCount).toBe(2);
    expect(hit.snippet).toContain("widget");
  });

  it("matches case-insensitively", async () => {
    const { source } = makeSource({ "a.md": "The WIDGET here." });
    const page = expectOk(await searchDocs(source, { query: "widget", mode: "text" }));
    expect(page.hits).toHaveLength(1);
  });

  it("ANDs all terms across the document", async () => {
    const { source } = makeSource({
      "both.md": "alpha in the first line\nbeta in the second",
      "one.md": "alpha only, no second term",
    });
    const page = expectOk(await searchDocs(source, { query: "alpha beta", mode: "text" }));
    expect(page.hits.map((h) => h.path)).toEqual(["both.md"]);
    expect(page.hits[0]?.offset).toBe(0);
  });

  it("ranks a document with more matches higher", async () => {
    const { source } = makeSource({ "few.md": "widget", "many.md": "widget widget widget" });
    const page = expectOk(await searchDocs(source, { query: "widget", mode: "text" }));
    expect(page.hits.map((h) => h.path)).toEqual(["many.md", "few.md"]);
    expect(page.hits[0]?.score).toBeLessThan(1);
    expect(page.hits[1]?.score).toBeGreaterThan(0);
  });

  it("does not return a document whose only support for a term is a marker", async () => {
    const { source } = makeSource({
      "annotated.md": `The widget ships on Friday.${MARKER_ROLLOUT}`,
      "prose.md": "The widget rollout ships on Friday.",
    });
    const page = expectOk(await searchDocs(source, { query: "widget rollout", mode: "text" }));
    expect(page.hits.map((h) => h.path)).toEqual(["prose.md"]);
  });

  it("does not let marker text reorder results by inflating the score", async () => {
    const { source } = makeSource({
      "annotated.md": `The widget ships on Friday.${marker("widget widget widget")}`,
      "twin.md": "The widget ships on Friday.",
    });
    const page = expectOk(await searchDocs(source, { query: "widget", mode: "text" }));
    const annotated = page.hits.find((h) => h.path === "annotated.md");
    const twin = page.hits.find((h) => h.path === "twin.md");
    expect(annotated?.matchCount).toBe(twin?.matchCount);
    expect(annotated?.score).toBe(twin?.score);
    // Ties break by path ascending, not by marker noise.
    expect(page.hits.map((h) => h.path)).toEqual(["annotated.md", "twin.md"]);
  });

  it("anchors the offset on prose even when a marker precedes it", async () => {
    const content = `${MARKER_ROLLOUT}\n\nThe widget ships on Friday.`;
    const { source } = makeSource({ "a.md": content });
    const page = expectOk(await searchDocs(source, { query: "widget", mode: "text" }));
    const hit = page.hits[0] as { offset: number; snippet: string };
    expect(hit.offset).toBe(content.indexOf("widget"));
    expect(content.slice(hit.offset, hit.offset + 6)).toBe("widget");
    expect(hit.snippet).toContain("widget");
  });

  it("skips an unreadable document instead of failing the sweep", async () => {
    const { source, reads } = makeSource(
      { "a.md": "widget one", "big.md": "widget two", "c.md": "widget three" },
      { unreadable: ["big.md"] }
    );
    const before = getCount("docs.search.doc_skipped");
    const page = expectOk(await searchDocs(source, { query: "widget", mode: "text" }));
    expect(reads).toEqual(["a.md", "big.md", "c.md"]);
    expect(page.hits.map((h) => h.path).sort()).toEqual(["a.md", "c.md"]);
    expect(getCount("docs.search.doc_skipped")).toBe(before + 1);
  });

  it("propagates a list failure", async () => {
    const source: SearchSweepSource = {
      async list() {
        return { ok: false, error: { code: "forbidden" } };
      },
      async read() {
        throw new Error("unreachable");
      },
    };
    const result = await searchDocs(source, { query: "widget", mode: "text" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("forbidden");
  });

  it("truncates at the limit and flags it", async () => {
    const docs: Record<string, string> = {};
    for (let i = 0; i < 5; i += 1) docs[`doc-${i}.md`] = "widget";
    const { source } = makeSource(docs, { pageSize: 2 });

    const capped = expectOk(await searchDocs(source, { query: "widget", mode: "text", limit: 2 }));
    expect(capped.hits).toHaveLength(2);
    expect(capped.truncated).toBe(true);

    const full = expectOk(await searchDocs(source, { query: "widget", mode: "text", limit: 5 }));
    expect(full.hits).toHaveLength(5);
    expect(full.truncated).toBe(false);
  });

  it("counts a successful search", async () => {
    const { source } = makeSource({ "a.md": "widget" });
    const before = getCount("docs.search");
    await searchDocs(source, { query: "widget", mode: "text" });
    expect(getCount("docs.search")).toBe(before + 1);
  });
});

// ---------------------------------------------------------------------------
// searchDocs — semantic seam
// ---------------------------------------------------------------------------

describe("searchDocs semantic mode", () => {
  it("fails as bad_request when no semantic searcher is wired (Phase A)", async () => {
    const { source, reads } = makeSource({ "a.md": "widget" });
    const result = await searchDocs(source, { query: "widget", mode: "semantic" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("bad_request");
      expect(result.error.detail).toContain("semantic");
    }
    // Never silently downgraded to a text scan.
    expect(reads).toEqual([]);
  });

  it("delegates to a wired searcher and applies the shared sort/truncate", async () => {
    const { source } = makeSource({ "a.md": "widget" });
    const result = await searchDocs(
      source,
      { query: "widget", mode: "semantic", limit: 1 },
      {
        workspaceId: "ws-1",
        semantic: {
          async search() {
            return {
              ok: true,
              value: {
                hits: [
                  { path: "low.md", score: 0.2 },
                  { path: "high.md", score: 0.9 },
                ],
              },
            };
          },
        },
      }
    );
    const page = expectOk(result);
    expect(page.mode).toBe("semantic");
    expect(page.hits.map((h) => h.path)).toEqual(["high.md"]);
    expect(page.truncated).toBe(true);
  });

  it("hands the searcher the source, workspace, trimmed query and limit", async () => {
    const { source } = makeSource({ "a.md": "widget" });
    let seen: SemanticSearchQuery | null = null;
    await searchDocs(
      source,
      { query: "  widget  ", mode: "semantic", limit: 7 },
      {
        workspaceId: "ws-42",
        semantic: {
          async search(q) {
            seen = q;
            return { ok: true, value: { hits: [] } };
          },
        },
      }
    );
    expect(seen).not.toBeNull();
    const q = seen as unknown as SemanticSearchQuery;
    expect(q.workspaceId).toBe("ws-42");
    expect(q.query).toBe("widget");
    expect(q.limit).toBe(7);
    expect(q.source).toBe(source);
  });

  it("is a server_error, not a bad_request, when a searcher is wired without a workspace id", async () => {
    const { source, reads } = makeSource({ "a.md": "widget" });
    const result = await searchDocs(
      source,
      { query: "widget", mode: "semantic" },
      {
        semantic: {
          async search() {
            throw new Error("must not be called");
          },
        },
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("server_error");
    expect(reads).toEqual([]);
  });

  it("does not count a failed semantic search", async () => {
    const { source } = makeSource({ "a.md": "widget" });
    const before = getCount("docs.search");
    const result = await searchDocs(
      source,
      { query: "widget", mode: "semantic" },
      {
        workspaceId: "ws-1",
        semantic: {
          async search() {
            return { ok: false, error: { code: "feature_unavailable", detail: "no model" } };
          },
        },
      }
    );
    expect(result.ok).toBe(false);
    expect(getCount("docs.search")).toBe(before);
  });
});

describe("folder and spelling", () => {
  const docs = {
    "eng/db.md": "We chose Postgres.",
    "eng/deep/ops.md": "Postgres backups.",
    "engine.md": "Postgres too.",
  };

  it("searches only below the folder, and never reads outside it", async () => {
    const { source, reads } = makeSource(docs);
    const result = await searchDocs(source, { query: "postgres", mode: "text", folder: "eng" });
    expect(result.ok && result.value.hits.map((h) => h.path).sort()).toEqual(["eng/db.md", "eng/deep/ops.md"]);
    expect(reads).not.toContain("engine.md");
  });

  it("corrects a typo only when asked and only when nothing matched", async () => {
    const ask = (query: string, correctTypos?: boolean) =>
      searchDocs(makeSource(docs).source, { query, mode: "text", ...(correctTypos ? { correctTypos } : {}) });
    const plain = await ask("postgress");
    expect(plain.ok && [plain.value.hits.length, plain.value.correctedQuery]).toEqual([0, undefined]);
    const corrected = await ask("postgress", true);
    expect(corrected.ok && [corrected.value.hits.length, corrected.value.correctedQuery]).toEqual([3, "postgres"]);
    const right = await ask("backups", true);
    expect(right.ok && [right.value.hits.length, right.value.correctedQuery]).toEqual([1, undefined]);
  });
});
