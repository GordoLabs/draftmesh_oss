/**
 * The extraction seam itself (issue #142): registry lookup, the contentHash-
 * keyed cache (positive and negative, LRU by char budget), the runner's
 * timeout / truncation / malformed-result guards, and the once-per-content
 * failure counter (invariants I2, I3, I7, I8).
 */
import { describe, it, expect } from "vitest";
import { getCount } from "@draftmesh/platform/obs/metrics";
import {
  EXTRACT_MAX_CHARS,
  createExtractionCache,
  createExtractorRegistry,
  runExtraction,
  type DocTextExtraction,
  type DocTextExtractor,
  type ExtractedDocText,
} from "../src/docs/extract.js";
import {
  createFixtureExtractor,
  createOversizedExtractor,
  createSlowExtractor,
  corruptDocBytes,
  fixtureDocBytes,
} from "../../../test/helpers/fixture-extractor.js";

const CTX = { workspaceId: "ws-1", path: "report.docx" };

function counting(inner: DocTextExtractor): DocTextExtractor & { calls: number } {
  const wrapped = {
    calls: 0,
    async extract(bytes: Uint8Array): Promise<ExtractedDocText> {
      wrapped.calls += 1;
      return inner.extract(bytes);
    },
  };
  return wrapped;
}

function seam(extractor?: DocTextExtractor, cacheOpts?: { maxTotalChars?: number; maxFailedEntries?: number }): DocTextExtraction {
  const registry = createExtractorRegistry();
  if (extractor !== undefined) registry.register("docx", extractor);
  return { registry, cache: createExtractionCache(cacheOpts) };
}

describe("registry", () => {
  it("answers registered formats and nothing else", () => {
    const registry = createExtractorRegistry();
    const extractor = createFixtureExtractor();
    registry.register("docx", extractor);
    expect(registry.get("docx")).toBe(extractor);
    expect(registry.get("xlsx")).toBeUndefined();
  });
});

describe("runExtraction", () => {
  it("extracts text and title from the fixture format", async () => {
    const outcome = await runExtraction(
      seam(createFixtureExtractor()),
      "docx",
      fixtureDocBytes("Q3 Report", "revenue grew in the quarter"),
      "sha256:aaa",
      CTX
    );
    expect(outcome).toEqual({
      ok: true,
      value: { title: "Q3 Report", text: "revenue grew in the quarter" },
    });
  });

  it("answers no_extractor for an unregistered format — no counter, no cache write", async () => {
    const extraction = seam();
    const before = getCount("docs.search.extract_failed");
    const first = await runExtraction(extraction, "docx", fixtureDocBytes("T", "t"), "sha256:bbb", CTX);
    expect(first).toEqual({ ok: false, reason: "no_extractor" });
    expect(getCount("docs.search.extract_failed")).toBe(before);
    // Registration is a composition-time act, but the miss must not have been
    // cached as a failure: the same content extracts once an extractor exists.
    extraction.registry.register("docx", createFixtureExtractor());
    const second = await runExtraction(extraction, "docx", fixtureDocBytes("T", "t"), "sha256:bbb", CTX);
    expect(second.ok).toBe(true);
  });

  it("I2: a cached positive answers without re-invoking the extractor", async () => {
    const extractor = counting(createFixtureExtractor());
    const extraction = seam(extractor);
    const bytes = fixtureDocBytes("T", "body text");
    const first = await runExtraction(extraction, "docx", bytes, "sha256:ccc", CTX);
    const second = await runExtraction(extraction, "docx", bytes, "sha256:ccc", CTX);
    expect(first).toEqual(second);
    expect(extractor.calls).toBe(1);
    // Changed bytes => changed hash => fresh extraction.
    await runExtraction(extraction, "docx", fixtureDocBytes("T", "other"), "sha256:ddd", CTX);
    expect(extractor.calls).toBe(2);
  });

  it("I3/I8: a throwing extractor fails once per content — counted and negative-cached", async () => {
    const extractor = counting(createFixtureExtractor());
    const extraction = seam(extractor);
    const before = getCount("docs.search.extract_failed");
    const first = await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:eee", CTX);
    const second = await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:eee", CTX);
    expect(first).toEqual({ ok: false, reason: "extraction_failed" });
    expect(second).toEqual({ ok: false, reason: "extraction_failed" });
    expect(extractor.calls).toBe(1);
    expect(getCount("docs.search.extract_failed")).toBe(before + 1);
  });

  it("treats a malformed result (non-string text) as extraction_failed", async () => {
    const malformed: DocTextExtractor = {
      extract: async () => ({ text: 42 }) as unknown as ExtractedDocText,
    };
    const outcome = await runExtraction(seam(malformed), "docx", fixtureDocBytes("T", "t"), "sha256:fff", CTX);
    expect(outcome).toEqual({ ok: false, reason: "extraction_failed" });
  });

  it("I4: discards a result past the timeout as extraction_failed", async () => {
    const extraction = seam(createSlowExtractor(80));
    const outcome = await runExtraction(
      extraction,
      "docx",
      fixtureDocBytes("T", "t"),
      "sha256:ggg",
      CTX,
      { timeoutMs: 10 }
    );
    expect(outcome).toEqual({ ok: false, reason: "extraction_failed" });
    // The failure is cached like any other — one parse per content version.
    const again = await runExtraction(extraction, "docx", fixtureDocBytes("T", "t"), "sha256:ggg", CTX, {
      timeoutMs: 10,
    });
    expect(again).toEqual({ ok: false, reason: "extraction_failed" });
  });

  it("I7: hard-truncates at EXTRACT_MAX_CHARS and sets the flag", async () => {
    const outcome = await runExtraction(
      seam(createOversizedExtractor(EXTRACT_MAX_CHARS + 5)),
      "docx",
      fixtureDocBytes("T", "t"),
      "sha256:hhh",
      CTX
    );
    if (!outcome.ok) throw new Error("expected success");
    expect(outcome.value.text.length).toBe(EXTRACT_MAX_CHARS);
    expect(outcome.value.truncated).toBe(true);
  });

  it("never sets the truncated flag under the cap", async () => {
    const outcome = await runExtraction(
      seam(createFixtureExtractor()),
      "docx",
      fixtureDocBytes("T", "short"),
      "sha256:iii",
      CTX
    );
    if (!outcome.ok) throw new Error("expected success");
    expect(outcome.value.truncated).toBeUndefined();
  });
});

describe("cache eviction", () => {
  it("evicts least-recently-used positives by char budget — eviction re-extracts, never corrupts", async () => {
    const extractor = counting(createFixtureExtractor());
    const extraction = seam(extractor, { maxTotalChars: 12 });
    const a = fixtureDocBytes("A", "aaaaaa"); // 6 chars of text
    const b = fixtureDocBytes("B", "bbbbbb");
    const c = fixtureDocBytes("C", "cccccc");
    await runExtraction(extraction, "docx", a, "sha256:a", CTX);
    await runExtraction(extraction, "docx", b, "sha256:b", CTX);
    expect(extractor.calls).toBe(2);
    // Touch A so B is the LRU entry, then overflow the budget with C.
    await runExtraction(extraction, "docx", a, "sha256:a", CTX);
    expect(extractor.calls).toBe(2);
    await runExtraction(extraction, "docx", c, "sha256:c", CTX);
    expect(extractor.calls).toBe(3);
    // A stayed warm; B was evicted and re-extracts with the same result.
    await runExtraction(extraction, "docx", a, "sha256:a", CTX);
    expect(extractor.calls).toBe(3);
    const again = await runExtraction(extraction, "docx", b, "sha256:b", CTX);
    expect(extractor.calls).toBe(4);
    expect(again).toEqual({ ok: true, value: { title: "B", text: "bbbbbb" } });
  });

  it("caps negative entries by count, oldest first", async () => {
    const extractor = counting(createFixtureExtractor());
    const extraction = seam(extractor, { maxFailedEntries: 2 });
    await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:n1", CTX);
    await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:n2", CTX);
    await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:n3", CTX);
    expect(extractor.calls).toBe(3);
    // n1 was evicted (count cap), so it parses again; n3 is still cached.
    await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:n1", CTX);
    expect(extractor.calls).toBe(4);
    await runExtraction(extraction, "docx", corruptDocBytes(), "sha256:n3", CTX);
    expect(extractor.calls).toBe(4);
  });
});
