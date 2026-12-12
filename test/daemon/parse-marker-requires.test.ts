/**
 * Phase 4: `requires` on the marker add and patch bodies.
 *
 *  - add accepts "human" | "addressee"; anything else is a 400 naming the key;
 *  - patch also accepts `null` (lift);
 *  - the bodies stay strict: an unknown key (`onBehalfOf`) is still a 400.
 *
 * Whether the marker TYPE may carry `requires` is the engine's check, not the parser's.
 */
import { describe, expect, it } from "vitest";
import { tryParseAddMarkerBody, tryParsePatchMarkerBody } from "@draftmesh/daemon/parse";

const ADD = {
  baseVersionId: "v1",
  type: "approval_request",
  anchor: { quote: "hello world", spliceByteOffset: 11 },
  payload: { request: "Please sign off." },
} as const;

const PATCH = { baseVersionId: "v1" } as const;

describe("tryParseAddMarkerBody — requires", () => {
  it.each(["human", "addressee"] as const)("accepts requires %s and carries it", (requires) => {
    const r = tryParseAddMarkerBody({ ...ADD, requires });
    expect(r.ok, r.ok ? "" : r.error).toBe(true);
    if (r.ok) expect(r.value.requires).toBe(requires);
  });

  it("is passed through for any marker type (type compatibility is the engine's)", () => {
    const r = tryParseAddMarkerBody({
      baseVersionId: "v1",
      type: "comment",
      anchor: { quote: "hello world", spliceByteOffset: 11 },
      payload: { text: "A comment." },
      requires: "human",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.requires).toBe("human");
  });

  it.each([["Human"], [3], [null], [""], [true], [{}]])("refuses requires %j by name", (requires) => {
    expect(tryParseAddMarkerBody({ ...ADD, requires })).toEqual({ ok: false, error: '"requires" must be human|addressee' });
  });

  it("absent → no key on the parsed body", () => {
    const r = tryParseAddMarkerBody({ ...ADD });
    expect(r.ok).toBe(true);
    if (r.ok) expect("requires" in r.value).toBe(false);
  });

  it("still refuses an unknown key", () => {
    expect(tryParseAddMarkerBody({ ...ADD, requires: "human", onBehalfOf: "p_1" })).toEqual({
      ok: false,
      error: 'unknown key: "onBehalfOf"',
    });
  });
});

describe("tryParsePatchMarkerBody — requires", () => {
  it("accepts null (lift) as a patch on its own", () => {
    const r = tryParsePatchMarkerBody({ ...PATCH, requires: null });
    expect(r).toEqual({ ok: true, value: { baseVersionId: "v1", requires: null } });
  });

  it.each(["human", "addressee"] as const)("accepts requires %s on its own", (requires) => {
    expect(tryParsePatchMarkerBody({ ...PATCH, requires })).toEqual({ ok: true, value: { baseVersionId: "v1", requires } });
  });

  it("combines with a close (the decorator judges the close against the new requirement)", () => {
    expect(tryParsePatchMarkerBody({ ...PATCH, requires: null, status: "resolved" })).toEqual({
      ok: true,
      value: { baseVersionId: "v1", requires: null, status: "resolved" },
    });
  });

  it.each([["Human"], ["bogus"], [3], [""], [false]])("refuses requires %j by name", (requires) => {
    const r = tryParsePatchMarkerBody({ ...PATCH, requires });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('"requires"');
  });

  it("absent → no key, and a body with nothing else is still refused", () => {
    const r = tryParsePatchMarkerBody({ ...PATCH, status: "resolved" });
    expect(r.ok).toBe(true);
    if (r.ok) expect("requires" in r.value).toBe(false);
    expect(tryParsePatchMarkerBody({ ...PATCH }).ok).toBe(false);
  });

  it("cannot ride a suggestion decision or a reply edit/withdraw", () => {
    expect(tryParsePatchMarkerBody({ ...PATCH, requires: "human", action: "accept" }).ok).toBe(false);
    expect(tryParsePatchMarkerBody({ ...PATCH, requires: null, withdrawReply: { replyId: "r1" } }).ok).toBe(false);
    expect(tryParsePatchMarkerBody({ ...PATCH, requires: "human", editReply: { replyId: "r1", text: "x" } }).ok).toBe(false);
  });

  it("still refuses an unknown key", () => {
    expect(tryParsePatchMarkerBody({ ...PATCH, requires: null, onBehalfOf: "p_1" })).toEqual({
      ok: false,
      error: 'unknown key: "onBehalfOf"',
    });
  });
});
