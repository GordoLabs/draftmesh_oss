// Issue #1407 Wave F: the TLS / trusted-proxy gate moved out of sync-service.ts
// into apps/server/src/transport-security.ts. These pin its rules on the new
// module: it fails closed (loopback is NOT trusted without a configured CIDR),
// a spoofed X-Forwarded-Proto from an untrusted peer is refused, and only a
// trusted proxy forwarding https passes.

import { describe, expect, it } from "vitest";
import {
  compileTrustedProxyCidrs,
  isRequestTransportSecure,
  isTrustedProxyPeer,
  type TransportSecurityConfig,
} from "@draftmesh/server/transport-security";

const required = (trustedProxyCidrs?: string[]): TransportSecurityConfig => ({
  requireSecureTransport: true,
  ...(trustedProxyCidrs !== undefined ? { trustedProxyCidrs } : {}),
});

describe("isRequestTransportSecure", () => {
  it("admits any peer when secure transport is not required", () => {
    const off: TransportSecurityConfig = { requireSecureTransport: false };
    expect(isRequestTransportSecure(off, {})).toBe(true);
    expect(isRequestTransportSecure(off, { peerIp: "203.0.113.9", forwardedProto: "http" })).toBe(true);
  });

  it("fails closed for a loopback peer when no trusted proxy is configured, even forwarding https", () => {
    expect(isRequestTransportSecure(required(), { peerIp: "127.0.0.1", forwardedProto: "https" })).toBe(false);
    expect(isRequestTransportSecure(required([]), { peerIp: "127.0.0.1", forwardedProto: "https" })).toBe(false);
    expect(isRequestTransportSecure(required([]), { peerIp: "::1", forwardedProto: "https" })).toBe(false);
  });

  it("refuses a spoofed X-Forwarded-Proto: https from a peer outside the trusted CIDRs", () => {
    const deps = required(["10.0.0.0/8"]);
    expect(isRequestTransportSecure(deps, { peerIp: "203.0.113.9", forwardedProto: "https" })).toBe(false);
    expect(isRequestTransportSecure(deps, { forwardedProto: "https" })).toBe(false);
  });

  it("admits a trusted proxy only when it forwarded https", () => {
    const deps = required(["10.0.0.0/8"]);
    expect(isRequestTransportSecure(deps, { peerIp: "10.1.2.3", forwardedProto: "https" })).toBe(true);
    expect(isRequestTransportSecure(deps, { peerIp: "10.1.2.3", forwardedProto: "http" })).toBe(false);
    expect(isRequestTransportSecure(deps, { peerIp: "10.1.2.3" })).toBe(false);
  });

  it("admits loopback once loopback is configured as the trusted proxy", () => {
    const deps = required(["127.0.0.1"]);
    expect(isRequestTransportSecure(deps, { peerIp: "127.0.0.1", forwardedProto: "https" })).toBe(true);
    expect(isRequestTransportSecure(deps, { peerIp: "127.0.0.2", forwardedProto: "https" })).toBe(false);
  });
});

describe("isTrustedProxyPeer", () => {
  it("fails closed on a missing peer or an empty list", () => {
    expect(isTrustedProxyPeer(undefined, ["10.0.0.0/8"])).toBe(false);
    expect(isTrustedProxyPeer("10.0.0.1", undefined)).toBe(false);
    expect(isTrustedProxyPeer("10.0.0.1", [])).toBe(false);
  });

  it("matches a plain IP entry and an IPv6 subnet", () => {
    expect(isTrustedProxyPeer("192.0.2.7", ["192.0.2.7"])).toBe(true);
    expect(isTrustedProxyPeer("192.0.2.8", ["192.0.2.7"])).toBe(false);
    expect(isTrustedProxyPeer("fd00::1", ["fd00::/8"])).toBe(true);
    expect(isTrustedProxyPeer("2001:db8::1", ["fd00::/8"])).toBe(false);
  });
});

describe("compileTrustedProxyCidrs", () => {
  it("throws synchronously and names the offending entry", () => {
    expect(() => compileTrustedProxyCidrs(["10.0.0.0/8", "bad/999"])).toThrow(/bad\/999/);
  });

  it("compiles a valid mixed list", () => {
    const list = compileTrustedProxyCidrs(["10.0.0.0/8", "192.0.2.7", "fd00::/8"]);
    expect(list.check("10.9.9.9", "ipv4")).toBe(true);
    expect(list.check("fd00::2", "ipv6")).toBe(true);
    expect(list.check("198.51.100.1", "ipv4")).toBe(false);
  });
});
