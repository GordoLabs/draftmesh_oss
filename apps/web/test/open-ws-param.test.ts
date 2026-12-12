// @vitest-environment node
//
// Unit tests for open-ws-param.ts.
// Pure functions — no DOM or window access needed.

import { describe, it, expect } from "vitest";
import { readOpenWsParam, stripOpenWsParam } from "../src/workspaces/open-ws-param";

// ---------------------------------------------------------------------------
// readOpenWsParam
// ---------------------------------------------------------------------------

describe("readOpenWsParam", () => {
  it("returns the param value when openWs is present and non-empty", () => {
    expect(readOpenWsParam("?openWs=W1")).toBe("W1");
  });

  it("returns null when openWs value is empty", () => {
    expect(readOpenWsParam("?openWs=")).toBeNull();
  });

  it("returns null when openWs value is whitespace-only", () => {
    expect(readOpenWsParam("?openWs=%20")).toBeNull();
  });

  it("returns null when search string is empty", () => {
    expect(readOpenWsParam("")).toBeNull();
  });

  it("returns null when openWs param is absent", () => {
    expect(readOpenWsParam("?foo=bar")).toBeNull();
  });

  it("returns the openWs value when other params are also present", () => {
    expect(readOpenWsParam("?foo=bar&openWs=W2")).toBe("W2");
  });
});

// ---------------------------------------------------------------------------
// stripOpenWsParam
// ---------------------------------------------------------------------------

describe("stripOpenWsParam", () => {
  it("removes openWs leaving only the base URL", () => {
    expect(stripOpenWsParam("http://127.0.0.1:4545/?openWs=W1")).toBe(
      "http://127.0.0.1:4545/"
    );
  });

  it("removes openWs and preserves other query params", () => {
    const result = stripOpenWsParam("http://127.0.0.1:4545/?openWs=W1&foo=bar");
    expect(result).toContain("foo=bar");
    expect(result).not.toContain("openWs");
  });

  it("removes openWs and retains the hash fragment", () => {
    const result = stripOpenWsParam("http://127.0.0.1:4545/?openWs=W1#frag");
    expect(result).toContain("#frag");
    expect(result).not.toContain("openWs");
  });

  it("returns href unchanged when openWs is not present", () => {
    const href = "http://127.0.0.1:4545/?foo=bar";
    expect(stripOpenWsParam(href)).toBe(href);
  });
});
