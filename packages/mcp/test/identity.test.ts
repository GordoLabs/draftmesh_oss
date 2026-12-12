// Declared agent identity (AGENT-002): sanitization at the trust boundary,
// the fallback chain, the stable per-name principalId, and the header
// encoding that carries a declaration across the stateless mount.

import { describe, expect, it } from "vitest";
import {
  AGENT_IDENTITY_HEADER,
  GENERIC_AGENT_NAME,
  MAX_AGENT_NAME_LENGTH,
  clientInfoAgentName,
  decodeAgentHeaderValue,
  encodeAgentHeaderValue,
  resolveAgentIdentity,
  sanitizeAgentName,
} from "../src/identity.js";

describe("sanitizeAgentName", () => {
  it("passes an ordinary name through untouched", () => {
    expect(sanitizeAgentName("Aria — research agent")).toBe("Aria — research agent");
  });

  it("strips control characters and collapses the gap they leave", () => {
    // The name lands in the portable file as an author string — control
    // characters could break the marker envelope (trust-boundary NFR).
    expect(sanitizeAgentName("Aria\x00\x1f agent\x7f")).toBe("Aria agent");
    expect(sanitizeAgentName("multi\n\nline\tname")).toBe("multi line name");
  });

  it("caps length", () => {
    const long = "a".repeat(MAX_AGENT_NAME_LENGTH * 2);
    expect(sanitizeAgentName(long)).toHaveLength(MAX_AGENT_NAME_LENGTH);
  });

  it("treats empty and whitespace/control-only input as undeclared", () => {
    expect(sanitizeAgentName(undefined)).toBeUndefined();
    expect(sanitizeAgentName("")).toBeUndefined();
    expect(sanitizeAgentName("   ")).toBeUndefined();
    expect(sanitizeAgentName("\x00\x01\x02")).toBeUndefined();
  });
});

describe("resolveAgentIdentity", () => {
  it("prefers the declared name", () => {
    const identity = resolveAgentIdentity("Aria — research agent", {
      name: "claude-code",
      version: "2.0.1",
    });
    expect(identity.name).toBe("Aria — research agent");
  });

  it("falls back to client info name + version", () => {
    const identity = resolveAgentIdentity(undefined, { name: "claude-code", version: "2.0.1" });
    expect(identity.name).toBe("claude-code 2.0.1");
  });

  it("falls back to the generic name — never empty, never a human", () => {
    const identity = resolveAgentIdentity(undefined, undefined);
    expect(identity.name).toBe(GENERIC_AGENT_NAME);
    expect(identity.name.length).toBeGreaterThan(0);
  });

  it("derives a stable per-name principalId outside the ULID namespace (epic OQ#2)", () => {
    const a = resolveAgentIdentity("Aria — research agent", undefined);
    const b = resolveAgentIdentity("Aria — research agent", undefined);
    expect(a.principalId).toBe(b.principalId);
    expect(a.principalId).toBe("agent-aria-research-agent");
    // A different declared name is a different identity.
    expect(resolveAgentIdentity("Scout", undefined).principalId).not.toBe(a.principalId);
  });
});

describe("clientInfoAgentName", () => {
  it("joins name and version", () => {
    expect(clientInfoAgentName({ name: "claude-code", version: "2.0.1" })).toBe(
      "claude-code 2.0.1"
    );
  });

  it("is undefined without client info or with an unusable one", () => {
    expect(clientInfoAgentName(undefined)).toBeUndefined();
    expect(clientInfoAgentName({ name: "", version: "" })).toBeUndefined();
  });
});

describe("header encoding", () => {
  it("round-trips a non-Latin-1 name (header values cannot carry it raw)", () => {
    const name = "Aria — research agent";
    expect(decodeAgentHeaderValue(encodeAgentHeaderValue(name))).toBe(name);
  });

  it("accepts an unencoded ASCII value literally", () => {
    expect(decodeAgentHeaderValue("Scout")).toBe("Scout");
  });

  it("takes an invalid percent-sequence literally rather than failing", () => {
    expect(decodeAgentHeaderValue("100% agent")).toBe("100% agent");
  });

  it("sanitizes after decoding — an encoded control character cannot sneak through", () => {
    expect(decodeAgentHeaderValue(encodeURIComponent("bad\x00name"))).toBe("bad name");
    expect(decodeAgentHeaderValue("")).toBeUndefined();
  });

  it("pins the header name the daemon and shim agree on", () => {
    expect(AGENT_IDENTITY_HEADER).toBe("x-draftmesh-agent");
  });
});
