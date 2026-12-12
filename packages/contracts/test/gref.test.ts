import { describe, expect, it } from "vitest";
import {
  googleReferenceHref,
  googleReferenceKind,
  isGoogleSlidesReference,
  googleTypeForMime,
  parseGoogleReference,
  serializeGoogleReference,
  validateGoogleReferenceForSave,
  type GoogleReference,
} from "../src/gref.js";

const BARE_DRIVE_FILE = JSON.stringify({
  url: "https://docs.google.com/document/d/abc123/edit",
  doc_id: "abc123",
  email: "owner@example.com",
});

describe("parseGoogleReference", () => {
  it("accepts a bare Drive-for-Desktop file with no enrichment", () => {
    const parsed = parseGoogleReference(BARE_DRIVE_FILE);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ref).toEqual({
      url: "https://docs.google.com/document/d/abc123/edit",
      docId: "abc123",
      email: "owner@example.com",
    });
  });

  it("maps the draftmesh key to metadata and ignores unknown keys", () => {
    const parsed = parseGoogleReference(
      JSON.stringify({
        doc_id: "abc123",
        resource_key: "ignored-by-us",
        draftmesh: {
          title: "Q3 Budget",
          mimeType: "application/vnd.google-apps.spreadsheet",
          modifiedTime: "2026-08-29T10:00:00Z",
          owners: ["owner@example.com"],
          fetchedAt: "2026-08-30T09:00:00Z",
          futureField: "ignored too",
        },
      })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ref.docId).toBe("abc123");
    expect(parsed.ref.metadata).toEqual({
      title: "Q3 Budget",
      mimeType: "application/vnd.google-apps.spreadsheet",
      modifiedTime: "2026-08-29T10:00:00Z",
      owners: ["owner@example.com"],
      fetchedAt: "2026-08-30T09:00:00Z",
    });
  });

  it("accepts a doc_id-only file and a url-only file", () => {
    expect(parseGoogleReference(JSON.stringify({ doc_id: "abc123" })).ok).toBe(true);
    expect(
      parseGoogleReference(
        JSON.stringify({ url: "https://drive.google.com/open?id=abc123" })
      ).ok
    ).toBe(true);
  });

  for (const [label, content] of [
    ["non-JSON", "not json at all"],
    ["a JSON array", "[1, 2, 3]"],
    ["a JSON object with no pointer", JSON.stringify({ email: "x@example.com" })],
    ["a url on a non-Google host", JSON.stringify({ url: "https://evil.example.com/doc" })],
    ["an http:// url", JSON.stringify({ url: "http://docs.google.com/document/d/abc/edit" })],
  ] as const) {
    it(`rejects ${label} with a reason`, () => {
      const parsed = parseGoogleReference(content);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.reason.length).toBeGreaterThan(0);
    });
  }

  it("drops a non-Google url but stays valid when a doc_id also exists", () => {
    const parsed = parseGoogleReference(
      JSON.stringify({ url: "https://evil.example.com/doc", doc_id: "abc123" })
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.ref.url).toBeUndefined();
    expect(parsed.ref.docId).toBe("abc123");
  });

  it("accepts every Google reference host", () => {
    for (const host of [
      "docs.google.com",
      "drive.google.com",
      "sheets.google.com",
      "slides.google.com",
    ]) {
      expect(parseGoogleReference(JSON.stringify({ url: `https://${host}/x` })).ok).toBe(true);
    }
  });
});

describe("serializeGoogleReference", () => {
  it("writes the raw superset shape with a trailing newline, and round-trips", () => {
    const ref: GoogleReference = {
      url: "https://docs.google.com/document/d/abc123/edit",
      docId: "abc123",
      email: "owner@example.com",
      metadata: { title: "Q3 Budget", owners: ["owner@example.com"] },
    };
    const serialized = serializeGoogleReference(ref);
    expect(serialized.endsWith("\n")).toBe(true);
    const raw = JSON.parse(serialized) as Record<string, unknown>;
    // Raw superset keys: Drive-for-Desktop fields at top level, DraftMesh
    // enrichment under the one namespaced key.
    expect(Object.keys(raw)).toEqual(["url", "doc_id", "email", "draftmesh"]);
    expect(raw["doc_id"]).toBe("abc123");

    const reparsed = parseGoogleReference(serialized);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.ref).toEqual(ref);
  });

  it("is byte-stable: serialize(parse(serialize(ref))) is identical", () => {
    const ref: GoogleReference = { docId: "abc123", metadata: { title: "T" } };
    const once = serializeGoogleReference(ref);
    const parsed = parseGoogleReference(once);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(serializeGoogleReference(parsed.ref)).toBe(once);
  });

  it("omits absent fields and an empty draftmesh object", () => {
    expect(JSON.parse(serializeGoogleReference({ docId: "x" }))).toEqual({ doc_id: "x" });
    expect(JSON.parse(serializeGoogleReference({ docId: "x", metadata: {} }))).toEqual({
      doc_id: "x",
    });
  });
});

describe("validateGoogleReferenceForSave", () => {
  it("mirrors the tolerant parse: bare Drive file ok, garbage refused", () => {
    expect(validateGoogleReferenceForSave(BARE_DRIVE_FILE)).toEqual({ ok: true });
    const bad = validateGoogleReferenceForSave("{broken");
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe("invalid_reference");
    expect(bad.detail.length).toBeGreaterThan(0);
  });
});

describe("googleReferenceHref", () => {
  it("prefers the stored url", () => {
    expect(
      googleReferenceHref({ url: "https://docs.google.com/document/d/abc/edit", docId: "abc" })
    ).toBe("https://docs.google.com/document/d/abc/edit");
  });

  it("derives the Drive open-by-id form from a docId, URL-encoding it", () => {
    expect(googleReferenceHref({ docId: "abc 123" })).toBe(
      "https://drive.google.com/open?id=abc%20123"
    );
  });

  it("returns null when the reference carries neither", () => {
    expect(googleReferenceHref({})).toBeNull();
  });
});

describe("googleTypeForMime", () => {
  it("maps the three Google mime types and defaults to unknown", () => {
    expect(googleTypeForMime("application/vnd.google-apps.document")).toBe("doc");
    expect(googleTypeForMime("application/vnd.google-apps.spreadsheet")).toBe("sheet");
    expect(googleTypeForMime("application/vnd.google-apps.presentation")).toBe("slides");
    expect(googleTypeForMime("application/pdf")).toBe("unknown");
    expect(googleTypeForMime(undefined)).toBe("unknown");
  });
});

describe("isGoogleSlidesReference", () => {
  it("recognises a deck by its enrichment mimeType", () => {
    expect(
      isGoogleSlidesReference({
        docId: "deck-1",
        metadata: { mimeType: "application/vnd.google-apps.presentation" },
      })
    ).toBe(true);
  });

  it("recognises a deck by its url alone — a bare Drive-for-Desktop file has no mimeType", () => {
    expect(
      isGoogleSlidesReference({ url: "https://docs.google.com/presentation/d/deck-1/edit" })
    ).toBe(true);
    expect(isGoogleSlidesReference({ url: "https://slides.google.com/d/deck-1/edit" })).toBe(true);
  });

  it("is false for Docs and Sheets, by either tell", () => {
    expect(
      isGoogleSlidesReference({ url: "https://docs.google.com/document/d/doc-1/edit" })
    ).toBe(false);
    expect(
      isGoogleSlidesReference({
        docId: "s1",
        metadata: { mimeType: "application/vnd.google-apps.spreadsheet" },
      })
    ).toBe(false);
  });

  it("a doc id alone says nothing — Drive ids are opaque and untyped", () => {
    expect(isGoogleSlidesReference({ docId: "deck-1" })).toBe(false);
    expect(isGoogleSlidesReference({ url: "https://drive.google.com/open?id=deck-1" })).toBe(false);
  });

  it("an unparseable url is not a throw", () => {
    expect(isGoogleSlidesReference({ url: "not a url" })).toBe(false);
  });
});

describe("googleReferenceKind", () => {
  it("prefers the enrichment mimeType over the url", () => {
    expect(
      googleReferenceKind({
        url: "https://docs.google.com/presentation/d/x/edit",
        metadata: { mimeType: "application/vnd.google-apps.document" },
      })
    ).toBe("doc");
  });

  it("falls back to the url path for each type", () => {
    expect(googleReferenceKind({ url: "https://docs.google.com/document/d/x/edit" })).toBe("doc");
    expect(googleReferenceKind({ url: "https://docs.google.com/spreadsheets/d/x/edit" })).toBe(
      "sheet"
    );
    expect(googleReferenceKind({ url: "https://docs.google.com/presentation/d/x/edit" })).toBe(
      "slides"
    );
    expect(googleReferenceKind({ url: "https://sheets.google.com/d/x" })).toBe("sheet");
    expect(googleReferenceKind({ url: "https://slides.google.com/d/x" })).toBe("slides");
  });

  it("is unknown for an opaque pointer, an open-by-id url, or an unparseable url", () => {
    expect(googleReferenceKind({ docId: "x" })).toBe("unknown");
    expect(googleReferenceKind({ url: "https://drive.google.com/open?id=x" })).toBe("unknown");
    expect(googleReferenceKind({ url: "not a url" })).toBe("unknown");
  });
});
