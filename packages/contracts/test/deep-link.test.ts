// Unit tests for the ONE shareable-deep-link builder (deep-link.ts).
//
// This builder is shared on purpose: the web share panel and the server's
// invitation email (issue #43) both mint through it, and two builders would
// be two ways to drift. These tests therefore guard BYTES, not just shape —
// in particular that adding the comment deep link's `&marker=` param left
// every pre-existing link byte-identical.
//
// The parser lives in apps/web (`workspaces/deep-link-param.ts`) and is
// covered by apps/web/test/deep-link-param.test.ts, including the round trip.

import { describe, expect, it } from "vitest";
import { buildDeepLinkHref, buildWorkspaceDeepLinkHref, type DeepLink } from "../src/deep-link.js";

const BASE = "https://app.example.com/";

describe("buildDeepLinkHref", () => {
  it("builds the document link with no fragment when section is null", () => {
    const href = buildDeepLinkHref(BASE, { ws: "ws-1", docPath: "guide.md", section: null });
    expect(href).toBe("https://app.example.com/?openWs=ws-1&doc=guide.md");
  });

  it("appends the section as the URL fragment", () => {
    const href = buildDeepLinkHref(BASE, {
      ws: "ws-1",
      docPath: "specs/plan.md",
      section: "retention",
    });
    expect(href).toBe("https://app.example.com/?openWs=ws-1&doc=specs%2Fplan.md#retention");
  });

  // ---------------------------------------------------------------------
  // The comment deep link (&marker=)
  // ---------------------------------------------------------------------

  it("appends marker after doc when one is supplied", () => {
    const href = buildDeepLinkHref(BASE, {
      ws: "ws-1",
      docPath: "guide.md",
      section: null,
      marker: "m-abc",
    });
    expect(href).toBe("https://app.example.com/?openWs=ws-1&doc=guide.md&marker=m-abc");
  });

  it("emits BYTE-IDENTICAL output to the pre-marker builder when marker is absent", () => {
    // The regression that matters most: share-panel.tsx and the server's
    // email-outbox.ts both mint links that must not suddenly grow a param.
    const withoutKey: DeepLink = { ws: "ws-1", docPath: "guide.md", section: "intro" };
    const withUndefined: DeepLink = { ...withoutKey, marker: undefined };
    const expected = "https://app.example.com/?openWs=ws-1&doc=guide.md#intro";
    expect(buildDeepLinkHref(BASE, withoutKey)).toBe(expected);
    expect(buildDeepLinkHref(BASE, withUndefined)).toBe(expected);
    expect(buildDeepLinkHref(BASE, withoutKey)).not.toContain("marker");
  });

  it("treats an empty marker as absent rather than emitting marker=", () => {
    // `?marker=` would parse back as a marker id of "" and fire a spurious
    // "comment not found" notice on arrival — see parseDeepLink.
    const href = buildDeepLinkHref(BASE, {
      ws: "ws-1",
      docPath: "guide.md",
      section: null,
      marker: "",
    });
    expect(href).toBe("https://app.example.com/?openWs=ws-1&doc=guide.md");
  });

  it("carries both marker and section when a caller supplies both", () => {
    // Nothing mints this today (handleCopyCommentLink passes section: null),
    // but the builder must not silently drop either — the CONSUMER decides
    // which wins, and it can only do that if both survive the URL.
    const href = buildDeepLinkHref(BASE, {
      ws: "ws-1",
      docPath: "guide.md",
      section: "intro",
      marker: "m-abc",
    });
    expect(href).toBe("https://app.example.com/?openWs=ws-1&doc=guide.md&marker=m-abc#intro");
  });

  it("percent-encodes a marker id so it cannot forge a second param or a fragment", () => {
    // Marker ids come from document bytes any editor can write, so a hostile
    // or merely careless id must not be able to inject `&doc=` or `#`.
    const href = buildDeepLinkHref(BASE, {
      ws: "ws-1",
      docPath: "guide.md",
      section: null,
      marker: "evil&doc=other.md#frag",
    });
    expect(href).toBe(
      "https://app.example.com/?openWs=ws-1&doc=guide.md&marker=evil%26doc%3Dother.md%23frag"
    );
    // Round-tripped through a URL parser, the smuggled params are inert.
    const parsed = new URL(href);
    expect(parsed.searchParams.get("doc")).toBe("guide.md");
    expect(parsed.searchParams.get("marker")).toBe("evil&doc=other.md#frag");
    expect(parsed.hash).toBe("");
  });

  it("overwrites rather than duplicates params already present on the base", () => {
    const href = buildDeepLinkHref("https://app.example.com/?openWs=stale&doc=stale.md", {
      ws: "ws-2",
      docPath: "fresh.md",
      section: null,
      marker: "m-1",
    });
    expect(href).toBe("https://app.example.com/?openWs=ws-2&doc=fresh.md&marker=m-1");
  });
});

describe("buildWorkspaceDeepLinkHref", () => {
  it("builds a workspace-only link with no doc param at all", () => {
    // `?openWs=` ALONE is the shell's "select this workspace, open nothing"
    // boot; a `doc=` param — even empty — would send it down the document
    // path instead. That is why this is a separate builder.
    const href = buildWorkspaceDeepLinkHref(BASE, "ws-1");
    expect(href).toBe("https://app.example.com/?openWs=ws-1");
    expect(href).not.toContain("doc=");
  });

  it("percent-encodes the workspace id and clears a stale doc/dir/marker on the base", () => {
    const href = buildWorkspaceDeepLinkHref(
      "https://app.example.com/?doc=stale.md&dir=old&marker=m-1#frag",
      "ws&doc=x"
    );
    expect(href).toBe("https://app.example.com/?openWs=ws%26doc%3Dx");
    const parsed = new URL(href);
    expect(parsed.searchParams.get("openWs")).toBe("ws&doc=x");
    expect(parsed.searchParams.get("doc")).toBeNull();
  });
});
