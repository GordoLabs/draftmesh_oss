import { describe, expect, it } from "vitest";
import { parseMarkers, serializeMarker, tryParseMarkerEnvelope, type Annotation } from "../src/markers/index.js";

function reserialize(a: Annotation): string {
  const r = serializeMarker(a);
  if (!r.ok) throw new Error(r.error);
  return r.marker;
}

const DANA = { name: "Dana", principalId: "u_dana", principalKind: "user" };

describe("marker onBehalfOf", () => {
  it("round-trips on the envelope, placed right after principalKind", () => {
    const source = `<!-- @draftmesh${JSON.stringify({
      type: "approval",
      id: "ap1",
      author: "release-bot",
      principalId: "agent_1",
      principalKind: "agent",
      onBehalfOf: DANA,
      timestamp: "2026-11-01T10:00:00.000Z",
      status: "open",
      payload: { decision: "approved", contentHash: "sha256:abc" },
    })} -->`;
    const parsed = parseMarkers(source);
    expect(parsed.degradedCount).toBe(0);
    const a = parsed.annotations[0] as Annotation;
    expect(a.onBehalfOf).toEqual(DANA);
    const out = reserialize(a);
    expect(out).toBe(source);
    expect(out.indexOf('"principalKind":"agent"')).toBeLessThan(out.indexOf('"onBehalfOf"'));
    expect(out.indexOf('"onBehalfOf"')).toBeLessThan(out.indexOf('"timestamp"'));
  });

  it("placement follows principalKind even when principalId/principalKind are absent", () => {
    const a = (parseMarkers('<!-- @draftmesh{"type":"comment","id":"c1","author":"bot","onBehalfOf":{"name":"Dana"},"anchor":"x","status":"open","payload":{"text":"hi"}} -->').annotations[0]) as Annotation;
    expect(reserialize(a)).toBe('<!-- @draftmesh{"type":"comment","id":"c1","author":"bot","onBehalfOf":{"name":"Dana"},"anchor":"x","status":"open","payload":{"text":"hi"}} -->');
  });

  it("round-trips on a reply, placed right after principalKind", () => {
    const reply = { id: "rp1", author: "release-bot", principalId: "agent_1", principalKind: "agent", onBehalfOf: { name: "Dana" }, timestamp: "2026-11-01T10:01:00.000Z", text: "done" };
    const source = `<!-- @draftmesh${JSON.stringify({ type: "comment", id: "c1", author: "Ann", status: "open", replies: [reply], payload: { text: "hi" } })} -->`;
    const a = parseMarkers(source).annotations[0] as Annotation;
    expect(a.replies[0]?.onBehalfOf).toEqual({ name: "Dana" });
    const out = reserialize(a);
    expect(out).toBe(source);
    const replyJson = out.slice(out.indexOf('"replies"'));
    expect(replyJson.indexOf('"principalKind":"agent"')).toBeLessThan(replyJson.indexOf('"onBehalfOf"'));
    expect(replyJson.indexOf('"onBehalfOf"')).toBeLessThan(replyJson.indexOf('"timestamp"'));
  });

  it.each([
    ["a number", 42],
    ["a missing name", { principalId: "u_dana" }],
    ["an empty name", { name: "" }],
    ["an unknown key", { name: "Dana", role: "owner" }],
    ["a group ref", { name: "Team", groupId: "g1" }],
    ["a string", "Dana"],
  ])("drops an invalid envelope onBehalfOf (%s) and still parses the marker", (_label, raw) => {
    const r = tryParseMarkerEnvelope({ type: "comment", id: "c1", author: "bot", principalKind: "agent", onBehalfOf: raw, payload: { text: "hi" } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).not.toHaveProperty("onBehalfOf");
  });

  it.each([
    ["a number", 7],
    ["a missing name", { principalKind: "user" }],
  ])("drops an invalid reply onBehalfOf (%s) and still parses the marker", (_label, raw) => {
    const source = `<!-- @draftmesh${JSON.stringify({ type: "comment", id: "c1", status: "open", replies: [{ author: "bot", text: "ok", onBehalfOf: raw }], payload: { text: "hi" } })} -->`;
    const parsed = parseMarkers(source);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations[0]?.replies[0]).not.toHaveProperty("onBehalfOf");
    expect(parsed.annotations[0]?.replies[0]?.text).toBe("ok");
  });

  it("emits no onBehalfOf key when absent", () => {
    const a = parseMarkers('<!-- @draftmesh{"type":"comment","id":"c1","author":"Ann","status":"open","replies":[{"author":"Bo","text":"x"}],"payload":{"text":"hi"}} -->').annotations[0] as Annotation;
    expect(reserialize(a)).not.toContain("onBehalfOf");
  });
});
