// The pure "which document is open" → address mapping shared by the mobile
// nav (issue #133) and the desktop shell (issue #313). The mobile adapter is
// pinned by mobile-reader-address.test.ts and the shells' wiring by their own
// suites; this file pins the core itself, including the arms a full-shell test
// cannot cheaply reach (unparsable href, foreign params riding through).

import { describe, expect, it } from "vitest";
import { addressForDoc, addressForHome } from "../src/workspaces/doc-address";

const BASE = "http://127.0.0.1:5173/";

describe("addressForDoc", () => {
  it("mints the document's durable address, section as the fragment", () => {
    const href = addressForDoc(BASE, { ws: "W1", docPath: "specs/plan.md" }, "retention");
    // Byte-for-byte the shared builder's output — the same link the share
    // panel and the invitation email mint.
    expect(href).toBe("http://127.0.0.1:5173/?openWs=W1&doc=specs%2Fplan.md#retention");
  });

  it("clears a leftover fragment when there is no section", () => {
    // A stale `#section` from an earlier document would be part of an address
    // that no longer means it.
    const href = addressForDoc(`${BASE}#old-section`, { ws: "W1", docPath: "a.md" }, null);
    expect(href).toBe("http://127.0.0.1:5173/?openWs=W1&doc=a.md");
  });

  it("clears openWs and doc for no document, keeping other params and the fragment", () => {
    // Neither is a capability, and the fragment is what a user expects to
    // outlive a copy of the address.
    const href = addressForDoc(`${BASE}?openWs=W1&doc=a.md&surface=mobile#sec`, null, null);
    expect(href).toBe("http://127.0.0.1:5173/?surface=mobile#sec");
  });

  it("returns the very same string when there is nothing to clear", () => {
    // Identity, not merely equivalence: both callers compare by `===` to skip
    // a redundant replaceState.
    const href = `${BASE}?surface=mobile`;
    expect(addressForDoc(href, null, null)).toBe(href);
  });

  it("drops a stale marker and dir when minting a DIFFERENT document's address", () => {
    // Boot from a comment link to a.md, then open b.md: the minted "durable"
    // address must not carry a.md's marker — shared onward, that marker wins
    // over the fragment and drives the reveal pipeline at the wrong document.
    const href = addressForDoc(
      `${BASE}?openWs=W1&doc=a.md&marker=m-9&dir=specs`,
      { ws: "W1", docPath: "b.md" },
      null
    );
    const url = new URL(href);
    expect(url.searchParams.get("doc")).toBe("b.md");
    expect(url.searchParams.get("marker")).toBeNull();
    expect(url.searchParams.get("dir")).toBeNull();
  });

  it("drops a stale marker and dir when the workspace differs", () => {
    // Same document path, other workspace: still a different address, so the
    // companions are still stale. Comparing only `doc` would pass everything
    // else in this file.
    const href = addressForDoc(
      `${BASE}?openWs=W1&doc=a.md&marker=m-9&dir=specs`,
      { ws: "W2", docPath: "a.md" },
      null
    );
    const url = new URL(href);
    expect(url.searchParams.get("openWs")).toBe("W2");
    expect(url.searchParams.get("marker")).toBeNull();
    expect(url.searchParams.get("dir")).toBeNull();
  });

  it("keeps a marker and dir while re-minting the SAME address they arrived on", () => {
    // No caller mints a marker through here, but none may destroy one either:
    // while exactly the document the marker link named is open, a reload — or
    // a copy of the address — still honours it.
    const href = addressForDoc(
      `${BASE}?openWs=W1&doc=a.md&marker=m-9&dir=specs`,
      { ws: "W1", docPath: "a.md" },
      null
    );
    const url = new URL(href);
    expect(url.searchParams.get("marker")).toBe("m-9");
    expect(url.searchParams.get("dir")).toBe("specs");
  });

  it("compares the DECODED doc param, so a nested path keeps its companions", () => {
    // The builder percent-encodes the separators (`doc=specs%2Fplan.md`) while
    // `searchParams.get` hands them back decoded. An implementation that
    // compared the raw query bytes would sweep the marker off the very address
    // it arrived on — and every other case here uses a separator-free path, so
    // only this one catches it.
    const href = addressForDoc(
      `${BASE}?openWs=W1&doc=specs%2Fplan.md&marker=m-9`,
      { ws: "W1", docPath: "specs/plan.md" },
      null
    );
    expect(new URL(href).searchParams.get("marker")).toBe("m-9");
  });

  it("preserves unrelated params through the document arm", () => {
    // `?surface=` in particular must ride through untouched — it has its own
    // owner (surface-choice.ts) and its own disposal rule.
    const href = addressForDoc(`${BASE}?surface=mobile`, { ws: "W1", docPath: "a.md" }, null);
    const url = new URL(href);
    expect(url.searchParams.get("surface")).toBe("mobile");
    expect(url.searchParams.get("openWs")).toBe("W1");
    expect(url.searchParams.get("doc")).toBe("a.md");
  });

  it("never throws on an href URL cannot parse", () => {
    // Both arms: a refactor that pushed the parse inside one of them would
    // fail only the other.
    expect(addressForDoc("not a url", null, null)).toBe("not a url");
    expect(addressForDoc("not a url", { ws: "W1", docPath: "a.md" }, null)).toBe("not a url");
  });
});

// Issue #468: the workspace Home is an address too — `?openWs=<ws>` alone.
describe("addressForHome", () => {
  it("mints `?openWs=<ws>` from a bare href", () => {
    expect(addressForHome(BASE, "W1")).toBe("http://127.0.0.1:5173/?openWs=W1");
  });

  it("drops doc, marker, dir and the fragment, keeping unrelated params", () => {
    // Each of those names a document or folder, not Home — a leftover `doc`
    // would win the boot precedence and reopen a document on reload.
    const href = addressForHome(
      `${BASE}?openWs=W1&doc=a.md&marker=c-1&dir=specs&surface=mobile#sec`,
      "W1"
    );
    expect(href).toBe("http://127.0.0.1:5173/?openWs=W1&surface=mobile");
  });

  it("re-points openWs at the selected workspace", () => {
    expect(addressForHome(`${BASE}?openWs=W1`, "W2")).toBe("http://127.0.0.1:5173/?openWs=W2");
  });

  it("returns the very same string when the href already is that Home", () => {
    const href = `${BASE}?openWs=W1`;
    expect(addressForHome(href, "W1")).toBe(href);
  });

  it("returns an unparsable href unchanged rather than throwing", () => {
    expect(addressForHome("not a url", "W1")).toBe("not a url");
  });
});
