import { describe, expect, it } from "vitest";
import {
  markerSpans,
  ownLineSpan,
  stripMarkerBytesForDisplay,
  stripMarkerBytesInWindow,
  stripMarkers,
  stripMarkersWithMap,
  stripSpansWithMap,
} from "@draftmesh/engine/docs/strip-markers";
import { contentHash } from "@draftmesh/engine/docs/content-hash";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"secret note"}} -->';

describe("stripMarkers (THE strip rule, shared by contentHash and export)", () => {
  it("removes a marker span plus its terminating newline", () => {
    const source = `# Title\n\n${MARKER}\nBody prose.\n`;
    const stripped = stripMarkers(source);
    expect(stripped).toBe("# Title\n\nBody prose.\n");
    expect(stripped).not.toContain("secret note");
  });

  it("removes a marker at EOF with no trailing newline", () => {
    const source = `Prose.\n${MARKER}`;
    expect(stripMarkers(source)).toBe("Prose.\n");
  });

  it("removes plain human HTML comments too — the parser annotates them, so the rule strips them", () => {
    const source = "Before\n<!-- just a human note -->\nAfter\n";
    expect(stripMarkers(source)).toBe("Before\nAfter\n");
  });

  it("leaves degraded (unparseable) marker-shaped spans, mirroring the hash rule", () => {
    const source = "Prose.\n<!-- @draftmesh{not valid json -->\n";
    expect(stripMarkers(source)).toBe(source);
  });

  it("returns content unchanged when there are no markers", () => {
    const source = "# Plain\n\nNothing here.\n";
    expect(stripMarkers(source)).toBe(source);
  });

  it("agrees with contentHash: a marker-only change never moves the hash", () => {
    const bare = "# Doc\n\nProse body.\n";
    const annotated = `# Doc\n\n${MARKER}\nProse body.\n`;
    expect(stripMarkers(annotated)).toBe(bare);
    expect(contentHash(annotated)).toBe(contentHash(bare));
  });
});

// ---------------------------------------------------------------------------
// markerSpans — the spans stripMarkers removes, exposed (issue #208)
// ---------------------------------------------------------------------------

describe("markerSpans", () => {
  it("reports the exact spans stripMarkers removes, newline included", () => {
    const source = `# Title\n\n${MARKER}\nBody prose.\n`;
    const spans = markerSpans(source);
    expect(spans).toHaveLength(1);
    const [span] = spans;
    // The span covers the envelope AND its terminating newline — an off-by-one
    // here would give a green strip and a silently shifted offset map.
    expect(source.slice(span!.start, span!.end)).toBe(`${MARKER}\n`);
    // Removing the reported spans by hand must reproduce stripMarkers exactly.
    expect(source.slice(0, span!.start) + source.slice(span!.end)).toBe(stripMarkers(source));
  });

  it("does NOT consume a newline that isn't there: a marker at EOF, and one mid-line", () => {
    const atEof = `Prose.\n${MARKER}`;
    const [eofSpan] = markerSpans(atEof);
    expect(atEof.slice(eofSpan!.start, eofSpan!.end)).toBe(MARKER);

    const midLine = `left ${MARKER} right\n`;
    const [midSpan] = markerSpans(midLine);
    expect(midLine.slice(midSpan!.start, midSpan!.end)).toBe(MARKER);
    expect(stripMarkers(midLine)).toBe("left  right\n");
  });

  it("returns spans sorted ascending and disjoint", () => {
    const source = `a\n${MARKER}\nb ${MARKER} c\n${MARKER}`;
    const spans = markerSpans(source);
    expect(spans).toHaveLength(3);
    for (let i = 1; i < spans.length; i += 1) {
      expect(spans[i]!.start).toBeGreaterThanOrEqual(spans[i - 1]!.end);
    }
  });

  it("reports nothing for a degraded marker-shaped span (the parser leaves it in prose)", () => {
    expect(markerSpans("Prose.\n<!-- @draftmesh{not valid json -->\n")).toEqual([]);
  });

  it("removes the exact original bytes of a spaces/tabs-indented own-line marker", () => {
    const source = `Before.\n \t ${MARKER}\nAfter.\n`;
    const [span] = markerSpans(source);
    expect(source.slice(span!.start, span!.end)).toBe(` \t ${MARKER}\n`);
    expect(stripMarkers(source)).toBe("Before.\nAfter.\n");
  });

  it("keeps the legacy span for column-zero and inline markers", () => {
    const columnZero = `${MARKER}\nAfter.\n`;
    const [columnSpan] = markerSpans(columnZero);
    expect(columnZero.slice(columnSpan!.start, columnSpan!.end)).toBe(`${MARKER}\n`);

    const inline = `Before ${MARKER} after.\n`;
    const [inlineSpan] = markerSpans(inline);
    expect(inline.slice(inlineSpan!.start, inlineSpan!.end)).toBe(MARKER);
    expect(stripMarkers(inline)).toBe("Before  after.\n");
  });
});

describe("ownLineSpan", () => {
  it("widens only a single-line indented envelope followed immediately by LF or EOF", () => {
    const lf = `  ${MARKER}\n`;
    expect(ownLineSpan(lf, 2, 2 + MARKER.length)).toEqual({ start: 0, end: lf.length });

    const eof = `\t${MARKER}`;
    expect(ownLineSpan(eof, 1, eof.length)).toEqual({ start: 0, end: eof.length });

    const trailing = `  ${MARKER} \n`;
    expect(ownLineSpan(trailing, 2, 2 + MARKER.length)).toEqual({
      start: 2,
      end: 2 + MARKER.length,
    });
  });

  it("treats CRLF conservatively and leaves indentation plus the line ending", () => {
    const source = `Before.\r\n  ${MARKER}\r\nAfter.\r\n`;
    const start = source.indexOf(MARKER);
    const close = start + MARKER.length;
    expect(ownLineSpan(source, start, close)).toEqual({ start, end: close });
    expect(stripMarkers(source)).toBe("Before.\r\n  \r\nAfter.\r\n");
  });
});

// ---------------------------------------------------------------------------
// The two DISPLAY-FRAGMENT variants (#208 parts C and D).
//
// `stripMarkerBytesForDisplay` is for a caller holding ONLY the fragment (an
// anchor quote), so it removes complete envelopes and nothing else.
// `stripMarkerBytesInWindow` is for a caller that still has the whole document
// (`buildSnippet`), so it can also remove the half an envelope the window
// clipped — from evidence rather than from a guess.
// ---------------------------------------------------------------------------

describe("stripMarkerBytesForDisplay", () => {
  it("removes a complete envelope, leaving a space so words do not fuse", () => {
    expect(stripMarkerBytesForDisplay(`left${MARKER}right`)).toBe("left right");
    expect(stripMarkerBytesForDisplay(`a${MARKER}b${MARKER}c`)).toBe("a b c");
  });

  // HALF an envelope is LEFT ALONE here. Inferring one from the fragment fires
  // on any `-->` or `<!--` in prose — `docs/archive/macos/requirements/
  // stories-markdown-comment-app.md` has a whole acceptance scenario about that
  // arrow — and throws away everything on the far side of it, match included.
  it("leaves a lone tail `-->` alone, and every word in front of it", () => {
    const prose = `The pipeline goes source --> parse --> render and then stops.`;
    expect(stripMarkerBytesForDisplay(prose)).toBe(prose);
  });

  it("leaves a lone head `<!--` alone, and every word after it", () => {
    const prose = `Grep the raw markdown for <!-- to count envelopes by hand.`;
    expect(stripMarkerBytesForDisplay(prose)).toBe(prose);
  });

  it("leaves prose that merely contains an arrow or an angle bracket", () => {
    expect(stripMarkerBytesForDisplay("a -> b, x < y")).toBe("a -> b, x < y");
  });

  it("empties a fragment that is nothing but marker bytes", () => {
    expect(stripMarkerBytesForDisplay(MARKER).trim()).toBe("");
  });

  it("agrees with the parser-driven rule on a whole document's PROSE", () => {
    // Not byte-identical (this one leaves a space where the parser's rule also
    // eats the terminating newline) — but it must never leave marker bytes the
    // real rule removes, which is the property display surfaces depend on.
    const source = `# Doc\n\n${MARKER}\nProse body.\n`;
    const display = stripMarkerBytesForDisplay(source);
    expect(display).not.toContain("@draftmesh");
    expect(display).not.toContain("<!--");
    expect(display).toContain("Prose body.");
    expect(display.replace(/\s+/g, " ").trim()).toBe(
      stripMarkers(source).replace(/\s+/g, " ").trim()
    );
  });
});

describe("stripMarkerBytesInWindow (the caller that still holds the document)", () => {
  it("removes a complete envelope inside the window", () => {
    const content = `left${MARKER}right`;
    expect(stripMarkerBytesInWindow(content, 0, content.length)).toBe("left right");
  });

  it("removes the tail of an envelope the window CLIPPED at its start", () => {
    const content = `Intro. ${MARKER}Risks section body.`;
    const start = content.indexOf("secret note"); // mid-envelope
    const out = stripMarkerBytesInWindow(content, start, content.length);
    expect(out).not.toContain("-->");
    expect(out).not.toContain("secret note");
    expect(out.trim()).toBe("Risks section body.");
  });

  it("removes the head of an envelope the window CLIPPED at its end", () => {
    const content = `Risks section body. ${MARKER} tail`;
    const end = content.indexOf("secret note");
    const out = stripMarkerBytesInWindow(content, 0, end);
    expect(out).not.toContain("<!--");
    expect(out.trim()).toBe("Risks section body.");
  });

  // The whole point of holding the document: an arrow in PROSE is not a clipped
  // envelope, and the fragment cannot tell the difference.
  it("leaves an arrow in prose — and the words before it — alone", () => {
    const content = "The pipeline goes source --> parse --> render and then stops.";
    expect(stripMarkerBytesInWindow(content, 0, content.length)).toBe(content);
    const from = content.indexOf("goes");
    expect(stripMarkerBytesInWindow(content, from, content.length)).toBe(content.slice(from));
  });

  // …and holding the document is still not enough on its own.
  // `findCommentRegions` pairs a `<!--` with the NEXT `-->` anywhere later, so
  // "inside a comment region" would declare a prose `<!--` and everything up to
  // some unrelated close a marker. The evidence is narrower: the bytes markdown
  // itself parsed as an `html` node (the same rule `apps/web/src/ui/
  // markdown-strip.ts` applies on the render path).
  it("leaves a `<!--` in an inline code span alone even when a later `-->` closes it", () => {
    const content =
      "Use a `<!--` to open a comment. Then keep writing prose here. Close with `-->` at the end.";
    expect(stripMarkerBytesInWindow(content, 0, content.length)).toBe(content);
  });

  it("removes the real envelope but keeps the prose it was falsely paired with", () => {
    const content = `Type \`<!--\` in Code view. ${MARKER} Then return to Viewing.`;
    const out = stripMarkerBytesInWindow(content, 0, content.length);
    expect(out).toContain("Type `<!--` in Code view."); // the code span is visible text
    expect(out).toContain("Then return to Viewing.");
    expect(out).not.toContain("@draftmesh");
    expect(out).not.toContain("secret note");
  });

  it("keeps an envelope a fenced code block shows as an example", () => {
    const content = `Example:\n\n\`\`\`markdown\n${MARKER}\n\`\`\`\n\nEnd.`;
    expect(stripMarkerBytesInWindow(content, 0, content.length)).toBe(content);
  });

  it("clamps a window that runs past either end of the content", () => {
    const content = "short prose";
    expect(stripMarkerBytesInWindow(content, -20, 999)).toBe(content);
    expect(stripMarkerBytesInWindow(content, 5, 2)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// stripMarkersWithMap — stripped-text offsets back to raw offsets (issue #208)
// ---------------------------------------------------------------------------

describe("stripMarkersWithMap", () => {
  it("returns exactly stripMarkers' text", () => {
    const source = `# Title\n\n${MARKER}\nBody prose.\n`;
    expect(stripMarkersWithMap(source).text).toBe(stripMarkers(source));
  });

  it("is the identity when there are no markers", () => {
    const source = "# Plain\n\nNothing here.\n";
    const map = stripMarkersWithMap(source);
    expect(map.text).toBe(source);
    for (const at of [0, 5, source.length]) {
      expect(map.toSourceStart(at)).toBe(at);
      expect(map.toSourceEnd(at)).toBe(at);
    }
  });

  it("maps every stripped range boundary back onto the same raw-document prefix", () => {
    // Preserve the original document context while checking the map. An
    // arbitrary raw fragment can begin at indentation that was inline in the
    // document and therefore is not itself a valid input to the own-line rule.
    const source = `Lead ${MARKER} middle ${MARKER}\ntail.\n`;
    const map = stripMarkersWithMap(source);
    for (let s = 0; s <= map.text.length; s += 1) {
      for (let e = s; e <= map.text.length; e += 3) {
        const throughStart = stripMarkers(source.slice(0, map.toSourceStart(s)));
        const throughEnd = stripMarkers(source.slice(0, map.toSourceEnd(e)));
        expect(throughStart).toBe(map.text.slice(0, s));
        expect(throughEnd).toBe(map.text.slice(0, e));
      }
    }
  });

  describe("start/end bias at a removal boundary", () => {
    // Raw `foo<!--m-->bar` → stripped `foobar`: stripped offset 3 is BOTH the
    // end of "foo" (raw 3) and the start of "bar" (raw 3 + marker length). One
    // mapper cannot serve both, and a wide END is what puts marker bytes into a
    // stored block-comment quote.
    const source = `foo${MARKER}bar`;
    const map = stripMarkersWithMap(source);
    const boundary = 3;

    it("maps a boundary START to just after the removed marker", () => {
      expect(map.toSourceStart(boundary)).toBe(3 + MARKER.length);
      expect(source.slice(map.toSourceStart(boundary))).toBe("bar");
    });

    it("maps a boundary END to just before the removed marker", () => {
      expect(map.toSourceEnd(boundary)).toBe(3);
      expect(source.slice(0, map.toSourceEnd(boundary))).toBe("foo");
    });

    it("agrees away from the boundary", () => {
      expect(map.toSourceStart(2)).toBe(2);
      expect(map.toSourceEnd(2)).toBe(2);
      expect(map.toSourceStart(6)).toBe(source.length);
      expect(map.toSourceEnd(6)).toBe(source.length);
    });
  });

  it("accumulates across back-to-back markers", () => {
    const source = `a${MARKER}b${MARKER}c`;
    const map = stripMarkersWithMap(source);
    expect(map.text).toBe("abc");
    expect(source.slice(map.toSourceStart(1), map.toSourceEnd(2))).toBe("b");
    expect(source.slice(map.toSourceStart(2), map.toSourceEnd(3))).toBe("c");
  });

  it("clamps out-of-range offsets to the stripped text", () => {
    const source = `x${MARKER}`;
    const map = stripMarkersWithMap(source);
    expect(map.toSourceStart(-5)).toBe(0);
    expect(map.toSourceEnd(-5)).toBe(0);
    expect(map.toSourceEnd(999)).toBe(1);
    expect(map.toSourceStart(999)).toBe(source.length);
  });

  it("is monotone non-decreasing on both mappers", () => {
    const source = `one ${MARKER}\ntwo ${MARKER} three\n`;
    const map = stripMarkersWithMap(source);
    for (let i = 1; i <= map.text.length; i += 1) {
      expect(map.toSourceStart(i)).toBeGreaterThanOrEqual(map.toSourceStart(i - 1));
      expect(map.toSourceEnd(i)).toBeGreaterThanOrEqual(map.toSourceEnd(i - 1));
      expect(map.toSourceStart(i)).toBeGreaterThanOrEqual(map.toSourceEnd(i));
    }
  });
});

// ---------------------------------------------------------------------------
// stripSpansWithMap — the same bookkeeping over an EXPLICIT span list.
//
// The render surfaces (issue #208, `apps/web/src/ui/markdown-strip.ts`) remove
// a strict SUBSET of the marker spans: only the bytes markdown itself parsed as
// html, because over-removal is conservative in a hash and content LOSS on
// screen. They compute the subset and hand it here, so the text/offset
// bookkeeping is never re-derived beside a renderer.
// ---------------------------------------------------------------------------

describe("stripSpansWithMap", () => {
  it("is what stripMarkersWithMap is, given the full span list", () => {
    const source = `Lead ${MARKER} middle ${MARKER}\ntail.\n`;
    const explicit = stripSpansWithMap(source, markerSpans(source));
    const full = stripMarkersWithMap(source);
    expect(explicit.text).toBe(full.text);
    for (let i = 0; i <= full.text.length; i += 1) {
      expect(explicit.toSourceStart(i)).toBe(full.toSourceStart(i));
      expect(explicit.toSourceEnd(i)).toBe(full.toSourceEnd(i));
    }
  });

  it("maps correctly when only SOME spans are removed", () => {
    // The render path's real shape: one marker is html and goes, another is
    // quoted inside a code fence and must stay — offsets past the survivor must
    // still land on raw positions.
    const source = `Lead ${MARKER} middle ${MARKER} tail`;
    const first = markerSpans(source)[0];
    expect(first).toBeDefined();
    const map = stripSpansWithMap(source, [first as { start: number; end: number }]);
    expect(map.text).toBe(`Lead  middle ${MARKER} tail`);
    const at = map.text.indexOf("tail");
    expect(source.slice(map.toSourceStart(at))).toBe("tail");
  });

  it("is the identity for an empty span list", () => {
    const source = `Lead ${MARKER} tail`;
    const map = stripSpansWithMap(source, []);
    expect(map.text).toBe(source);
    expect(map.toSourceStart(7)).toBe(7);
    expect(map.toSourceEnd(7)).toBe(7);
  });
});
