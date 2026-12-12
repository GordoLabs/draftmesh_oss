// The OSS front's Host allowlist and Origin rule (p2-interfaces §9.2, §9.3).
import type * as http from "node:http";
import { describe, expect, it } from "vitest";
import {
  hostAllowed,
  isLoopbackHostname,
  originAllowedForPost,
  wantsHtml,
} from "../../src/oss/request-gates.js";

const LOCAL = "http://127.0.0.1:4400";
const PUBLIC = "https://docs.example.com";

describe("hostAllowed", () => {
  it.each([
    ["127.0.0.1", LOCAL, true],
    ["127.0.0.1:4400", LOCAL, true],
    ["127.0.0.1:1", LOCAL, true],
    ["localhost", LOCAL, true],
    ["localhost:4400", LOCAL, true],
    ["LOCALHOST:4400", LOCAL, true],
    ["[::1]", LOCAL, true],
    ["[::1]:4400", LOCAL, true],
    ["docs.example.com", PUBLIC, true],
    ["DOCS.Example.COM:443", PUBLIC, true],
    ["docs.example.com:8443", PUBLIC, true],
    ["docs.example.com", LOCAL, false],
    ["evil.example", LOCAL, false],
    ["evil.example:4400", PUBLIC, false],
    ["docs.example.com.evil.example", PUBLIC, false],
    ["127.0.0.1.evil.example", LOCAL, false],
    ["::1", LOCAL, false],
    ["[::1", LOCAL, false],
    ["127.0.0.1:abc", LOCAL, false],
    ["127.0.0.1:4400:1", LOCAL, false],
    ["", LOCAL, false],
    ["[::2]:4400", LOCAL, false],
  ] as const)("Host %j under %s → %s", (host, origin, expected) => {
    expect(hostAllowed(host, origin)).toBe(expected);
  });

  it("accepts the bracketed IPv6 public origin hostname", () => {
    expect(hostAllowed("[2001:db8::1]:4400", "http://[2001:db8::1]:4400")).toBe(true);
    expect(hostAllowed("[2001:db8::2]:4400", "http://[2001:db8::1]:4400")).toBe(false);
  });

  it("refuses absent and multi-valued Host headers", () => {
    expect(hostAllowed(undefined, LOCAL)).toBe(false);
    expect(hostAllowed(["127.0.0.1", "127.0.0.1"], LOCAL)).toBe(false);
  });

  it("survives an unparseable public origin (loopback only)", () => {
    expect(hostAllowed("127.0.0.1", "not a url")).toBe(true);
    expect(hostAllowed("docs.example.com", "not a url")).toBe(false);
  });
});

describe("originAllowedForPost", () => {
  it.each([
    // exact match
    [LOCAL, LOCAL, true],
    [PUBLIC, PUBLIC, true],
    ["https://docs.example.com", "https://docs.example.com:443", true],
    // loopback aliases on the same port
    ["http://localhost:4400", LOCAL, true],
    ["http://[::1]:4400", LOCAL, true],
    ["http://127.0.0.1:4400", "http://localhost:4400", true],
    // another port on loopback is same-site for cookies, so refused
    ["http://127.0.0.1:9999", LOCAL, false],
    ["http://localhost:3000", LOCAL, false],
    ["http://localhost", LOCAL, false],
    // scheme mismatch
    ["http://docs.example.com", PUBLIC, false],
    ["https://127.0.0.1:4400", LOCAL, false],
    // a non-loopback public origin has no aliases
    ["http://localhost:443", PUBLIC, false],
    ["https://localhost", PUBLIC, false],
    // null / absent / malformed
    ["null", LOCAL, false],
    ["", LOCAL, false],
    ["http://127.0.0.1:4400/", LOCAL, false],
    ["http://127.0.0.1:4400/path", LOCAL, false],
    ["HTTP://127.0.0.1:4400", LOCAL, false],
    ["file://", LOCAL, false],
    ["not a url", LOCAL, false],
    ["https://evil.example", PUBLIC, false],
    ["https://docs.example.com.evil.example", PUBLIC, false],
  ] as const)("Origin %j under %s → %s", (origin, publicOrigin, expected) => {
    expect(originAllowedForPost(origin, publicOrigin)).toBe(expected);
  });

  it("refuses an absent or multi-valued Origin", () => {
    expect(originAllowedForPost(undefined, LOCAL)).toBe(false);
    expect(originAllowedForPost([LOCAL, LOCAL], LOCAL)).toBe(false);
  });

  it("does not alias loopback origins onto an https loopback public origin", () => {
    expect(originAllowedForPost("https://localhost:4400", "https://localhost:4400")).toBe(true);
    expect(originAllowedForPost("http://localhost:4400", "https://localhost:4400")).toBe(false);
    expect(originAllowedForPost("https://127.0.0.1:4400", "https://localhost:4400")).toBe(false);
  });
});

describe("isLoopbackHostname", () => {
  it.each([
    ["127.0.0.1", true],
    ["localhost", true],
    ["LocalHost", true],
    ["[::1]", true],
    ["::1", true],
    ["127.0.0.2", false],
    ["docs.example.com", false],
    ["", false],
  ] as const)("%j → %s", (h, expected) => {
    expect(isLoopbackHostname(h)).toBe(expected);
  });
});

describe("wantsHtml", () => {
  const req = (method: string, accept?: string | string[]): http.IncomingMessage =>
    ({ method, headers: accept === undefined ? {} : { accept } }) as unknown as http.IncomingMessage;

  it("is a GET/HEAD navigation asking for text/html", () => {
    expect(wantsHtml(req("GET", "text/html,application/xhtml+xml"))).toBe(true);
    expect(wantsHtml(req("HEAD", "TEXT/HTML"))).toBe(true);
    expect(wantsHtml(req("GET", ["application/json", "text/html"]))).toBe(true);
  });

  it("is false for other methods, other types, and no Accept", () => {
    expect(wantsHtml(req("POST", "text/html"))).toBe(false);
    expect(wantsHtml(req("GET", "application/json"))).toBe(false);
    expect(wantsHtml(req("GET"))).toBe(false);
  });
});
