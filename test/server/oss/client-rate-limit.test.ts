import type * as http from "node:http";
import { describe, expect, it } from "vitest";
import { clientKey, clientKeyInfo, createSlidingWindowLimiter, normalizeAddress } from "@draftmesh/server/auth/client-rate-limit";

function req(remoteAddress: string | undefined, xff?: string | string[]): http.IncomingMessage {
  return {
    headers: xff === undefined ? {} : { "x-forwarded-for": xff },
    socket: { remoteAddress },
  } as unknown as http.IncomingMessage;
}

describe("normalizeAddress", () => {
  it("accepts IPv4/IPv6, strips brackets, lower-cases and unmaps IPv4-mapped IPv6", () => {
    expect(normalizeAddress(" 203.0.113.7 ")).toBe("203.0.113.7");
    expect(normalizeAddress("[2001:DB8::1]")).toBe("2001:db8::1");
    expect(normalizeAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("refuses non-addresses", () => {
    for (const v of ["", "unknown", "203.0.113.7:443", "example.com", "1".repeat(80), undefined, null]) {
      expect(normalizeAddress(v)).toBeNull();
    }
  });
});

describe("clientKey", () => {
  it("is the socket peer, ignoring X-Forwarded-For, when the proxy is not trusted", () => {
    expect(clientKey(req("::ffff:127.0.0.1", "203.0.113.7"), false)).toBe("127.0.0.1");
  });

  it("is the RIGHT-MOST X-Forwarded-For entry (the one the trusted proxy appended) when the proxy is trusted", () => {
    expect(clientKey(req("10.0.0.1", "nope, 203.0.113.7, 198.51.100.1"), true)).toBe("198.51.100.1");
    expect(clientKey(req("10.0.0.1", ["bad", "198.51.100.1, 203.0.113.7"]), true)).toBe("203.0.113.7");
  });

  it("a client rotating the entries it writes itself (left of the proxy's) keeps one key", () => {
    // An appending proxy (nginx $proxy_add_x_forwarded_for, ALB) puts the real peer last.
    const keys = new Set<string>();
    for (let i = 0; i < 20; i++) keys.add(clientKey(req("10.0.0.1", `10.${i}.${i}.1, 203.0.113.7`), true));
    expect([...keys]).toEqual(["203.0.113.7"]);
  });

  it("falls back to the socket peer, never to an earlier client-written entry, when the right-most is not an address", () => {
    expect(clientKey(req("10.0.0.1", "203.0.113.7, garbage"), true)).toBe("10.0.0.1");
    expect(clientKey(req("10.0.0.1", "garbage, also-garbage"), true)).toBe("10.0.0.1");
    expect(clientKey(req("10.0.0.1"), true)).toBe("10.0.0.1");
    expect(clientKey(req(undefined), true)).toBe("unknown");
  });

  it("keys IPv6 on the /64, so one end-site allocation is one key", () => {
    const a = clientKey(req("2001:db8:1:2:aaaa::1"), false);
    expect(clientKey(req("2001:DB8:1:2:bbbb:cccc:dddd:2"), false)).toBe(a);
    expect(clientKey(req("10.0.0.1", "2001:db8:1:2::9"), true)).toBe(a);
    expect(clientKey(req("2001:db8:1:3::1"), false)).not.toBe(a);
    expect(clientKey(req("[::ffff:203.0.113.7]"), false)).toBe("203.0.113.7");
  });
});

describe("clientKeyInfo: shared keys", () => {
  it("a socket peer on loopback, a private range, link-local or ULA is a shared (proxy) key", () => {
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.9", "169.254.1.1", "fd00::5", "fe80::1"]) {
      expect(clientKeyInfo(req(peer), false).shared).toBe(true);
      // trustedProxy with no usable header falls back to the same shared peer.
      expect(clientKeyInfo(req(peer, "garbage"), true).shared).toBe(true);
    }
    expect(clientKeyInfo(req(undefined), false).shared).toBe(true);
  });

  it("a public socket peer, or a trusted proxy's appended entry, is a per-client key", () => {
    expect(clientKeyInfo(req("203.0.113.7"), false)).toEqual({ key: "203.0.113.7", shared: false });
    expect(clientKeyInfo(req("2001:db8::1"), false).shared).toBe(false);
    expect(clientKeyInfo(req("127.0.0.1", "203.0.113.7"), true)).toEqual({ key: "203.0.113.7", shared: false });
    // A header naming only private addresses names no public client: the right-most one, shared.
    expect(clientKeyInfo(req("127.0.0.1", "192.168.1.9"), true)).toEqual({ key: "192.168.1.9", shared: true });
    // Without trustedProxy the header is ignored: the loopback peer is the shared key.
    expect(clientKeyInfo(req("127.0.0.1", "203.0.113.7"), false)).toEqual({ key: "127.0.0.1", shared: true });
  });
});

describe("clientKeyInfo: trustedProxy header walk", () => {
  it("skips inner proxy hops in a private range: a two-hop chain keys on the client, not the inner proxy", () => {
    // AWS ALB -> nginx ingress ($proxy_add_x_forwarded_for) -> DraftMesh.
    expect(clientKeyInfo(req("10.0.2.9", "203.0.113.7, 10.0.1.5"), true)).toEqual({ key: "203.0.113.7", shared: false });
    expect(clientKeyInfo(req("10.0.2.9", "198.51.100.1, 203.0.113.7, 10.0.1.5, fd00::3"), true)).toEqual({
      key: "203.0.113.7",
      shared: false,
    });
    // Two different users behind the same inner hop get two keys.
    expect(clientKey(req("10.0.2.9", "198.51.100.1, 10.0.1.5"), true)).not.toBe(clientKey(req("10.0.2.9", "198.51.100.2, 10.0.1.5"), true));
  });

  it("ignores the header from a socket peer outside the proxy ranges: a direct caller cannot choose its key", () => {
    const keys = new Set<string>();
    for (let i = 0; i < 20; i++) keys.add(clientKey(req("198.51.100.77", `203.0.113.${i}`), true));
    expect([...keys]).toEqual(["198.51.100.77"]);
    expect(clientKeyInfo(req("198.51.100.77", "203.0.113.1"), true)).toEqual({ key: "198.51.100.77", shared: false });
    // No usable peer: no header either.
    expect(clientKeyInfo(req(undefined, "203.0.113.1"), true)).toEqual({ key: "unknown", shared: true });
  });

  it("an all-private header keys on the right-most entry (never a client-written one further left), shared", () => {
    expect(clientKeyInfo(req("127.0.0.1", "10.9.9.9, 192.168.1.9"), true)).toEqual({ key: "192.168.1.9", shared: true });
    // A non-address stops the walk: a public entry left of it was written by the client.
    expect(clientKeyInfo(req("127.0.0.1", "203.0.113.7, junk, 10.0.1.5"), true)).toEqual({ key: "10.0.1.5", shared: true });
  });
});

describe("createSlidingWindowLimiter", () => {
  it("admits up to the limit per key, then refuses with Retry-After from the oldest hit", () => {
    let t = 1_000_000;
    const lim = createSlidingWindowLimiter({ limit: 2, windowMs: 60_000, maxKeys: 10, now: () => t });
    expect(lim.hit("a")).toEqual({ ok: true });
    t += 15_000;
    expect(lim.hit("a")).toEqual({ ok: true });
    t += 5_000;
    expect(lim.hit("a")).toEqual({ ok: false, retryAfterSeconds: 40 });
    expect(lim.hit("b")).toEqual({ ok: true });
    t += 40_000;
    expect(lim.hit("a")).toEqual({ ok: true });
  });

  it("never holds more than maxKeys keys; a new key is refused, never evicting a live one", () => {
    let t = 0;
    const lim = createSlidingWindowLimiter({ limit: 1, windowMs: 60_000, maxKeys: 3, now: () => t });
    for (const k of ["a", "b", "c"]) expect(lim.hit(k).ok).toBe(true);
    for (let i = 0; i < 100; i++) expect(lim.hit(`x${i}`).ok).toBe(false);
    expect(lim.size()).toBe(3);
    // "a" still holds its spent budget: it was not evicted and re-admitted.
    expect(lim.hit("a").ok).toBe(false);
    t += 61_000;
    expect(lim.hit("x0").ok).toBe(true);
    expect(lim.size()).toBe(1);
  });
});
