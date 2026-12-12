// Regression suite for the rate-limiter keying fix: behind the mandatory
// TLS-terminating trusted proxy the socket peer is ALWAYS the proxy, so
// keying the per-IP bucket on it collapsed every guest into one global
// bucket (any 120 req/min from anyone 429'd the whole guest surface) while
// a token-enumeration attacker was never throttled per-source.
import { describe, it, expect } from "vitest";
import { guestClientIp, normalizeIpKey } from "@draftmesh/server/guest/rate-limit";

const PROXY = "10.0.0.7";
const CIDRS = ["10.0.0.0/8"];

describe("guestClientIp", () => {
  it("uses the rightmost X-Forwarded-For hop when the peer is a trusted proxy", () => {
    expect(guestClientIp(PROXY, "203.0.113.9", CIDRS)).toBe("203.0.113.9");
    expect(guestClientIp(PROXY, "1.2.3.4, 203.0.113.9", CIDRS)).toBe("203.0.113.9");
  });

  it("ignores X-Forwarded-For entirely from an untrusted peer", () => {
    expect(guestClientIp("198.51.100.20", "203.0.113.9", CIDRS)).toBe("198.51.100.20");
    expect(guestClientIp("198.51.100.20", "spoofed, 1.1.1.1", undefined)).toBe("198.51.100.20");
  });

  it("attacker-writable deeper hops cannot rotate the key", () => {
    // Client controls everything left of the last comma; the trusted proxy
    // appends the real client as the final hop.
    const a = guestClientIp(PROXY, "fake1, fake2, 203.0.113.9", CIDRS);
    const b = guestClientIp(PROXY, "other1, other2, 203.0.113.9", CIDRS);
    expect(a).toBe(b);
  });

  it("trusted proxy with no header falls back to the proxy address (visible misconfig, not a bypass)", () => {
    expect(guestClientIp(PROXY, undefined, CIDRS)).toBe(PROXY);
    expect(guestClientIp(PROXY, "  ", CIDRS)).toBe(PROXY);
  });

  it("multi-value header arrays use the last header's last hop", () => {
    expect(guestClientIp(PROXY, ["1.1.1.1", "2.2.2.2, 203.0.113.9"], CIDRS)).toBe("203.0.113.9");
  });

  it("undefined peer stays undefined (shared 'unknown' bucket downstream)", () => {
    expect(guestClientIp(undefined, "203.0.113.9", CIDRS)).toBeUndefined();
  });
});

describe("normalizeIpKey", () => {
  it("IPv4 and v4-mapped IPv6 collapse to the same key", () => {
    expect(normalizeIpKey("1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIpKey("::ffff:1.2.3.4")).toBe("1.2.3.4");
  });

  it("IPv6 normalizes to the /64 so one allocation is one bucket", () => {
    const a = normalizeIpKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    const b = normalizeIpKey("2001:db8:1:2:eeee:ffff:0:1");
    const other = normalizeIpKey("2001:db8:1:3::1");
    expect(a).toBe(b);
    expect(a).not.toBe(other);
  });

  it("compressed and bracketed forms normalize consistently", () => {
    expect(normalizeIpKey("2001:db8::1")).toBe(normalizeIpKey("[2001:0db8:0:0:0:0:0:1]"));
  });
});
