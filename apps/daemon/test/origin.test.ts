// SEC002-origin: origin gate hardening tests.

import { describe, it, expect } from "vitest";
import { isAllowedHost, isAllowedOrigin, isLoopbackHost } from "../src/host/origin.js";

// ---------------------------------------------------------------------------
// isLoopbackHost (unchanged; smoke-checked here)
// ---------------------------------------------------------------------------

describe("isLoopbackHost", () => {
  it("accepts localhost", () => expect(isLoopbackHost("localhost")).toBe(true));
  it("accepts localhost:8080", () => expect(isLoopbackHost("localhost:8080")).toBe(true));
  it("accepts 127.0.0.1:3000", () => expect(isLoopbackHost("127.0.0.1:3000")).toBe(true));
  it("accepts [::1]", () => expect(isLoopbackHost("[::1]")).toBe(true));
  it("accepts [::1]:8080", () => expect(isLoopbackHost("[::1]:8080")).toBe(true));
  it("rejects external host", () => expect(isLoopbackHost("example.com")).toBe(false));
  it("rejects undefined", () => expect(isLoopbackHost(undefined)).toBe(false));
});

describe("isAllowedHost (cloud host gate)", () => {
  const allowed = ["app.example.com"];
  it("accepts a configured hostname", () =>
    expect(isAllowedHost("app.example.com", allowed)).toBe(true));
  it("accepts a configured hostname with port", () =>
    expect(isAllowedHost("app.example.com:443", allowed)).toBe(true));
  it("is case-insensitive", () =>
    expect(isAllowedHost("App.EXAMPLE.com", allowed)).toBe(true));
  it("rejects an unconfigured hostname", () =>
    expect(isAllowedHost("evil.example.com", allowed)).toBe(false));
  it("rejects a suffix-confusable hostname", () =>
    expect(isAllowedHost("xapp.example.com", allowed)).toBe(false));
  it("rejects everything when the allowlist is empty (local mode)", () =>
    expect(isAllowedHost("app.example.com", [])).toBe(false));
  it("rejects undefined/empty Host", () => {
    expect(isAllowedHost(undefined, allowed)).toBe(false);
    expect(isAllowedHost("", allowed)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isAllowedOrigin — origin present
// ---------------------------------------------------------------------------

describe("isAllowedOrigin — origin present", () => {
  it("allows loopback origin http://localhost", () => {
    expect(isAllowedOrigin("http://localhost", [])).toBe(true);
  });

  it("allows loopback origin http://127.0.0.1:5173", () => {
    expect(isAllowedOrigin("http://127.0.0.1:5173", [])).toBe(true);
  });

  it("allows loopback origin http://[::1]:3000", () => {
    expect(isAllowedOrigin("http://[::1]:3000", [])).toBe(true);
  });

  it("allows origin in allowed list", () => {
    expect(isAllowedOrigin("https://app.example.com", ["https://app.example.com"])).toBe(true);
  });

  it("rejects origin not in allowed list", () => {
    expect(isAllowedOrigin("https://evil.com", ["https://app.example.com"])).toBe(false);
  });

  it("rejects non-loopback origin with empty allowed list", () => {
    expect(isAllowedOrigin("https://example.com", [])).toBe(false);
  });

  it("ignores Sec-Fetch opts when origin is present (allowed loopback)", () => {
    expect(
      isAllowedOrigin("http://localhost", [], { secFetchSite: "cross-site", secFetchDest: "empty" }),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isAllowedOrigin — origin undefined, Sec-Fetch present
// ---------------------------------------------------------------------------

describe("isAllowedOrigin — origin undefined, Sec-Fetch present", () => {
  it("allows same-origin Sec-Fetch-Site", () => {
    expect(isAllowedOrigin(undefined, [], { secFetchSite: "same-origin" })).toBe(true);
  });

  it("allows same-origin with any dest", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "same-origin", secFetchDest: "document" }),
    ).toBe(true);
  });

  it("allows top-level navigation: none + document", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "none", secFetchDest: "document" }),
    ).toBe(true);
  });

  it("rejects none + script (not a document navigation)", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "none", secFetchDest: "script" }),
    ).toBe(false);
  });

  it("rejects none + empty (fetch subresource)", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "none", secFetchDest: "empty" }),
    ).toBe(false);
  });

  it("rejects cross-site subresource (no-cors image)", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "cross-site", secFetchDest: "image" }),
    ).toBe(false);
  });

  it("rejects same-site subresource without origin", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "same-site", secFetchDest: "empty" }),
    ).toBe(false);
  });

  // Regression: the redirect back from the identity provider after sign-in lands as
  // cross-site + document with no Origin (the chain is scored at its most restrictive
  // hop). Refusing it served a raw `forbidden` JSON page right after login that a plain
  // reload cleared. A top-level document navigation is safe — the initiator's page is
  // replaced and same-origin policy blocks it reading the response.
  it("allows cross-site with secFetchDest document (post-sign-in landing navigation)", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "cross-site", secFetchDest: "document" }),
    ).toBe(true);
  });

  // A FRAMED cross-site navigation is dest: iframe, not document — still refused
  // (clickjacking), so the relaxation above is strictly top-level.
  it("rejects cross-site with secFetchDest iframe (framed cross-site navigation)", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "cross-site", secFetchDest: "iframe" }),
    ).toBe(false);
  });

  it("rejects cross-site + empty dest (subresource read — the case this gate exists for)", () => {
    expect(
      isAllowedOrigin(undefined, [], { secFetchSite: "cross-site", secFetchDest: "empty" }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isAllowedOrigin — origin undefined, no Sec-Fetch headers
// ---------------------------------------------------------------------------
// The behavior depends on whether opts is provided:
//   - opts absent (undefined): API surface gate — allow header-less clients (bearer token is auth)
//   - opts present (even {}): UI surface gate — fail closed without Sec-Fetch signals

describe("isAllowedOrigin — origin undefined, no Sec-Fetch headers", () => {
  it("allows when no opts provided (API surface gate: header-less clients permitted)", () => {
    expect(isAllowedOrigin(undefined, [])).toBe(true);
  });

  it("fails closed with empty opts object (UI surface gate: no Sec-Fetch signals)", () => {
    expect(isAllowedOrigin(undefined, [], {})).toBe(false);
  });

  it("allows when no opts provided even with a populated allowed list (API surface gate)", () => {
    expect(isAllowedOrigin(undefined, ["https://app.example.com"])).toBe(true);
  });
});
