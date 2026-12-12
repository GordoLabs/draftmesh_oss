// Unit tests for deep-link-param.ts's parseDeepLink/buildDeepLinkHref: pure,
// side-effect-free helpers for the `?openWs=<ws>&doc=<docPath>#<section>`
// shareable section-deep-link URL shape. Guards the parser's "never throws,
// always a discriminated result" contract and the builder's round-trip with
// the parser.

import { describe, expect, it } from "vitest";
import {
  buildDeepLinkHref,
  buildHomeDeepLinkHref,
  parseDeepLink,
  parseDirDeepLink,
  parseHomeDeepLink,
} from "../src/workspaces/deep-link-param";

describe("parseDeepLink", () => {
  it("returns { ok: false } for a malformed href rather than throwing", () => {
    expect(parseDeepLink("not a url")).toEqual({ ok: false });
    expect(parseDeepLink("")).toEqual({ ok: false });
  });

  it("returns { ok: false } when openWs is absent", () => {
    const result = parseDeepLink("https://host/?doc=guide.md");
    expect(result).toEqual({ ok: false });
  });

  it("returns { ok: false } when openWs is empty or whitespace-only", () => {
    expect(parseDeepLink("https://host/?openWs=&doc=guide.md")).toEqual({ ok: false });
    expect(parseDeepLink("https://host/?openWs=%20%20&doc=guide.md")).toEqual({ ok: false });
  });

  it("returns { ok: false } when doc is absent", () => {
    const result = parseDeepLink("https://host/?openWs=ws-1");
    expect(result).toEqual({ ok: false });
  });

  it("returns { ok: false } when doc is empty or whitespace-only", () => {
    expect(parseDeepLink("https://host/?openWs=ws-1&doc=")).toEqual({ ok: false });
    expect(parseDeepLink("https://host/?openWs=ws-1&doc=%20%20")).toEqual({ ok: false });
  });

  it("parses section: null when there is no fragment", () => {
    const result = parseDeepLink("https://host/?openWs=ws-1&doc=guide.md");
    expect(result).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null },
    });
  });

  it("parses the fragment (without the leading #) as section", () => {
    const result = parseDeepLink("https://host/?openWs=ws-1&doc=guide.md#my-section");
    expect(result).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: "my-section" },
    });
  });

  it("trims surrounding whitespace from ws and docPath", () => {
    const result = parseDeepLink("https://host/?openWs=%20ws-1%20&doc=%20guide.md%20");
    expect(result).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null },
    });
  });
});

describe("buildDeepLinkHref", () => {
  it("omits the fragment when section is null", () => {
    const href = buildDeepLinkHref("https://host/", { ws: "ws-1", docPath: "guide.md", section: null });
    const url = new URL(href);
    expect(url.searchParams.get("openWs")).toBe("ws-1");
    expect(url.searchParams.get("doc")).toBe("guide.md");
    expect(url.hash).toBe("");
  });

  it("includes the fragment when section is set", () => {
    const href = buildDeepLinkHref("https://host/", {
      ws: "ws-1",
      docPath: "guide.md",
      section: "my-section",
    });
    const url = new URL(href);
    expect(url.hash).toBe("#my-section");
  });

  it("round-trips through parseDeepLink", () => {
    const href = buildDeepLinkHref("https://host/", {
      ws: "ws-1",
      docPath: "guide.md",
      section: "my-section",
    });
    const parsed = parseDeepLink(href);
    expect(parsed).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: "my-section" },
    });
  });

  it("round-trips a null section through parseDeepLink", () => {
    const href = buildDeepLinkHref("https://host/", { ws: "ws-1", docPath: "guide.md", section: null });
    const parsed = parseDeepLink(href);
    expect(parsed).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null },
    });
  });
});

// ---------------------------------------------------------------------------
// Comment deep link: `?openWs=<ws>&doc=<docPath>&marker=<markerId>`
//
// Parsed by parseDeepLink rather than a third function — it is the document
// shape plus one param. The invariants worth pinning are that a marker-less
// link is COMPLETELY unaffected (the `marker` key is omitted, not set to
// undefined, so `toStrictEqual` on the old shape still holds), and that a
// blank `?marker=` reads as absent rather than as an id of "".
// ---------------------------------------------------------------------------

describe("parseDeepLink — marker", () => {
  it("parses the marker param", () => {
    const result = parseDeepLink("https://host/?openWs=ws-1&doc=guide.md&marker=m-abc");
    expect(result).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null, marker: "m-abc" },
    });
  });

  it("OMITS the marker key entirely when the param is absent", () => {
    // toStrictEqual, not toEqual: toEqual would pass for `marker: undefined`
    // too, and an explicit undefined key is exactly what would break a
    // strict-equality assertion elsewhere on the pre-existing shape.
    const result = parseDeepLink("https://host/?openWs=ws-1&doc=guide.md#intro");
    expect(result).toStrictEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: "intro" },
    });
  });

  it("treats an empty or whitespace-only marker as ABSENT, not as an id of ''", () => {
    // An id of "" would resolve against no annotation and raise a spurious
    // "this comment is no longer in this document" notice on every such link.
    expect(parseDeepLink("https://host/?openWs=ws-1&doc=guide.md&marker=")).toStrictEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null },
    });
    expect(parseDeepLink("https://host/?openWs=ws-1&doc=guide.md&marker=%20%20")).toStrictEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null },
    });
  });

  it("trims surrounding whitespace from the marker id", () => {
    const result = parseDeepLink("https://host/?openWs=ws-1&doc=guide.md&marker=%20m-abc%20");
    expect(result).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null, marker: "m-abc" },
    });
  });

  it("still fails the whole parse when doc is missing, marker or not", () => {
    // The marker rides ALONG with a document link; it never substitutes for
    // one. Without `doc` there is nothing to open the marker inside of.
    expect(parseDeepLink("https://host/?openWs=ws-1&marker=m-abc")).toEqual({ ok: false });
    expect(parseDeepLink("https://host/?doc=guide.md&marker=m-abc")).toEqual({ ok: false });
  });

  it("parses both marker and section when a URL carries both", () => {
    // The parser reports both faithfully; arbitration (marker wins) is the
    // consumer's job — see stashRevealTarget in connection-screens.tsx.
    const result = parseDeepLink("https://host/?openWs=ws-1&doc=guide.md&marker=m-abc#intro");
    expect(result).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: "intro", marker: "m-abc" },
    });
  });

  it("round-trips a marker through buildDeepLinkHref → parseDeepLink", () => {
    const href = buildDeepLinkHref("https://host/", {
      ws: "ws-1",
      docPath: "specs/plan.md",
      section: null,
      marker: "m-abc",
    });
    expect(parseDeepLink(href)).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "specs/plan.md", section: null, marker: "m-abc" },
    });
  });

  it("round-trips a marker id containing URL metacharacters", () => {
    const markerId = "m/1?x=2&y=3#z";
    const href = buildDeepLinkHref("https://host/", {
      ws: "ws-1",
      docPath: "guide.md",
      section: null,
      marker: markerId,
    });
    expect(parseDeepLink(href)).toEqual({
      ok: true,
      value: { ws: "ws-1", docPath: "guide.md", section: null, marker: markerId },
    });
  });
});

// Issue #468: `?openWs=<ws>` with no doc/dir is the workspace HOME address.
describe("parseHomeDeepLink / buildHomeDeepLinkHref", () => {
  it("parses a bare openWs as a Home link, trimmed", () => {
    expect(parseHomeDeepLink("https://host/?openWs=%20ws-1%20")).toEqual({
      ok: true,
      value: { ws: "ws-1" },
    });
  });

  it("refuses a missing, blank or unparsable openWs without throwing", () => {
    expect(parseHomeDeepLink("https://host/")).toEqual({ ok: false });
    expect(parseHomeDeepLink("https://host/?openWs=%20")).toEqual({ ok: false });
    expect(parseHomeDeepLink("not a url")).toEqual({ ok: false });
  });

  it("leaves document and directory links to their own parsers", () => {
    // Exactly one parser claims any href — a Home parse of a document link
    // would let a boot select the workspace AND open the document twice over.
    expect(parseHomeDeepLink("https://host/?openWs=ws-1&doc=a.md")).toEqual({ ok: false });
    expect(parseHomeDeepLink("https://host/?openWs=ws-1&dir=specs")).toEqual({ ok: false });
  });

  it("round-trips, and never parses as a document or directory link", () => {
    const href = buildHomeDeepLinkHref("https://host/?doc=a.md&marker=m&dir=d&keep=1#sec", { ws: "ws-1" });
    expect(href).toBe("https://host/?keep=1&openWs=ws-1");
    expect(parseHomeDeepLink(href)).toEqual({ ok: true, value: { ws: "ws-1" } });
    expect(parseDeepLink(href)).toEqual({ ok: false });
    expect(parseDirDeepLink(href)).toEqual({ ok: false });
  });
});
