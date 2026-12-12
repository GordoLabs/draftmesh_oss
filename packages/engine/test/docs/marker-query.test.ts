/**
 * The one "is this addressed to me?" rule (marker-query.ts). Every consumer —
 * the markers query, the phone inbox partition, `computeApproval`'s request
 * auto-resolve, the desktop request picker — asks this function, so its
 * shape is pinned here rather than inferred from any one of them.
 */
import { describe, expect, it, vi } from "vitest";
import type { Annotation, DocListPage, PrincipalRef } from "@draftmesh/contracts";
import { getCount } from "@draftmesh/platform/obs/metrics";
import {
  markerMatches,
  nameAddressesDisplayName,
  refMatchesFilter,
  refMatchesPrincipal,
  refMatchesStamp,
  resolveFilterPeers,
  sweepMarkers,
} from "../../src/docs/marker-query.js";
import type { MarkerSweepSource } from "../../src/docs/marker-query.js";
import { buildReadResult } from "../../src/docs/read-result.js";
import { anchoredBlockHash } from "../../src/docs/anchored-block.js";
import type { DocPrincipal, DocResult, ReadResult } from "../../src/docs/doc-store.js";

const RAJ: DocPrincipal = {
  principalId: "p-raj",
  displayName: "Raj Mehta",
  email: "raj@acme.example",
  principalKind: "user",
};

describe("nameAddressesDisplayName", () => {
  it("matches the whole label, case-insensitively, trimmed", () => {
    expect(nameAddressesDisplayName("raj mehta", "Raj Mehta")).toBe(true);
    expect(nameAddressesDisplayName("  Raj Mehta ", "Raj Mehta")).toBe(true);
  });

  it("matches a single word against one whole word of the label (the sticky note)", () => {
    expect(nameAddressesDisplayName("Raj", "Raj Mehta")).toBe(true);
    expect(nameAddressesDisplayName("mehta", "Raj Mehta")).toBe(true);
  });

  it("matches a single word against the local part of an address-shaped label", () => {
    // provisionPrincipal's fallback when the identity provider had no name.
    expect(nameAddressesDisplayName("Raj", "raj@acme.example")).toBe(true);
    expect(nameAddressesDisplayName("acme.example", "raj@acme.example")).toBe(true);
  });

  it("does NOT match a substring, a multi-word guess, or an empty name", () => {
    expect(nameAddressesDisplayName("Ra", "Raj Mehta")).toBe(false);
    expect(nameAddressesDisplayName("Raj M", "Raj Mehta")).toBe(false);
    expect(nameAddressesDisplayName("", "Raj Mehta")).toBe(false);
    expect(nameAddressesDisplayName("   ", "Raj Mehta")).toBe(false);
    expect(nameAddressesDisplayName("Raj", "")).toBe(false);
  });
});

describe("refMatchesPrincipal", () => {
  it("principalId wins outright, in both directions", () => {
    expect(refMatchesPrincipal({ name: "Someone Else", principalId: "p-raj" }, "me", RAJ)).toBe(true);
    expect(refMatchesPrincipal({ name: "Raj Mehta", principalId: "p-other" }, "me", RAJ)).toBe(false);
  });

  it("falls back to the name rule ONLY for the 'me' filter", () => {
    expect(refMatchesPrincipal({ name: "Raj" }, "me", RAJ)).toBe(true);
    expect(refMatchesPrincipal({ name: "raj mehta" }, "me", RAJ)).toBe(true);
    // An explicit id filter cannot be satisfied by a name-only ref.
    expect(refMatchesPrincipal({ name: "Raj Mehta" }, "p-raj", RAJ)).toBe(false);
  });

  it("survives a hand-authored ref with no usable name", () => {
    expect(refMatchesPrincipal({} as PrincipalRef, "me", RAJ)).toBe(false);
    expect(refMatchesPrincipal({ name: 7 as unknown as string }, "me", RAJ)).toBe(false);
  });

  it("answers the same through refMatchesStamp, id-less stamp included", () => {
    expect(refMatchesStamp({ name: "Raj" }, { principalId: "p-raj", displayName: "Raj Mehta" })).toBe(true);
    expect(refMatchesStamp({ name: "Raj" }, { displayName: "Raj Mehta" })).toBe(true);
    // An id-addressed request is never answered by an unidentified writer.
    expect(refMatchesStamp({ name: "Raj", principalId: "p-raj" }, { displayName: "Raj Mehta" })).toBe(false);
  });

  it("'me' is the person under every alias — an id-addressed ref matches any of their ids (#274)", () => {
    // The cloud host stamps with the WorkOS user id and its roster addresses
    // by the principal row id; "me" has to mean the person.
    const cloudRaj = { ...RAJ, aliases: ["01RAJROW"] };
    expect(refMatchesPrincipal({ name: "Raj Mehta", principalId: "01RAJROW" }, "me", cloudRaj)).toBe(true);
    expect(refMatchesPrincipal({ name: "Raj Mehta", principalId: "p-raj" }, "me", cloudRaj)).toBe(true);
    expect(refMatchesPrincipal({ name: "Raj Mehta", principalId: "p-other" }, "me", cloudRaj)).toBe(false);
    // An explicit id filter stays an exact id — never widened by the caller's aliases.
    expect(refMatchesPrincipal({ name: "Raj Mehta", principalId: "01RAJROW" }, "p-raj", cloudRaj)).toBe(false);
    // No aliases is the old rule; an empty alias matches nothing.
    expect(refMatchesPrincipal({ name: "x", principalId: "01RAJROW" }, "me", RAJ)).toBe(false);
    expect(refMatchesPrincipal({ name: "x", principalId: "01RAJROW" }, "me", { ...RAJ, aliases: [""] })).toBe(false);
    expect(
      refMatchesStamp(
        { name: "Raj", principalId: "01RAJROW" },
        { principalId: "p-raj", displayName: "Raj Mehta", aliases: ["01RAJROW"] }
      )
    ).toBe(true);
  });
});

describe("markerMatches", () => {
  function marker(over: Partial<Annotation>): Annotation {
    return {
      type: "approval_request",
      id: "ar-1",
      author: "Dana Whitfield",
      status: "open",
      replies: [],
      payload: {},
      spliceByteOffset: 0,
      ...over,
    } as Annotation;
  }

  it("finds a request addressed by first name alone under assignedTo=me", () => {
    const m = marker({ assignedTo: { name: "Raj" } });
    expect(markerMatches(m, { assignedTo: "me" }, RAJ)).toBe(true);
    expect(markerMatches(m, { assignedTo: "me", status: "resolved" }, RAJ)).toBe(false);
  });

  it("finds a name-only mention on a reply under mentions=me", () => {
    const m = marker({
      type: "comment",
      replies: [{ author: "Dana Whitfield", text: "Raj?", mentions: [{ name: "raj" }] }],
    });
    expect(markerMatches(m, { mentions: "me" }, RAJ)).toBe(true);
    expect(markerMatches(m, { mentions: "p-raj" }, RAJ)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issue #1176: an EXPLICIT filter matches any id the host knows the NAMED
// principal by. The peers are keyed on the filter's id, never the caller's.
// ---------------------------------------------------------------------------

function annotation(over: Partial<Annotation>): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Aria",
    status: "open",
    replies: [],
    payload: {},
    spliceByteOffset: 0,
    ...over,
  } as Annotation;
}

describe("refMatchesFilter (#1176)", () => {
  it("an explicit id matches a ref carrying one of its peers", () => {
    expect(refMatchesFilter({ name: "Dana", principalId: "01ROW" }, "user_dana", RAJ, ["01ROW"])).toBe(true);
    expect(refMatchesFilter({ name: "Dana", principalId: "01ROW" }, "user_dana", RAJ)).toBe(false);
    expect(refMatchesFilter({ name: "Dana", principalId: "01OTHER" }, "user_dana", RAJ, ["01ROW"])).toBe(false);
  });

  it("an explicit id still matches itself", () => {
    expect(refMatchesFilter({ name: "Dana", principalId: "user_dana" }, "user_dana", RAJ, ["01ROW"])).toBe(true);
    expect(refMatchesFilter({ name: "Dana", principalId: "user_dana" }, "user_dana", RAJ)).toBe(true);
  });

  it("an id-less (name-only) ref never matches an explicit filter, even with a peer named the same", () => {
    expect(refMatchesFilter({ name: "01ROW" }, "user_dana", RAJ, ["01ROW", "Dana"])).toBe(false);
    expect(refMatchesFilter({ name: "Dana", principalId: "" }, "user_dana", RAJ, [""])).toBe(false);
  });

  it("'me' ignores the peers and answers exactly what refMatchesPrincipal answers", () => {
    const cloudRaj = { ...RAJ, aliases: ["01RAJROW"] };
    const refs: PrincipalRef[] = [
      { name: "Raj" },
      { name: "x", principalId: "p-raj" },
      { name: "x", principalId: "01RAJROW" },
      { name: "x", principalId: "01PEER" },
      { name: "Someone" },
    ];
    for (const ref of refs) {
      for (const who of [RAJ, cloudRaj]) {
        expect(refMatchesFilter(ref, "me", who, ["01PEER"])).toBe(refMatchesPrincipal(ref, "me", who));
      }
    }
    expect(refMatchesFilter({ name: "x", principalId: "01PEER" }, "me", RAJ, ["01PEER"])).toBe(false);
  });
});

describe("markerMatches with filter peers (#1176)", () => {
  it("assignedTo:user_dana with peers [01ROW] finds a marker assigned to 01ROW", () => {
    const m = annotation({ assignedTo: { name: "Dana", principalId: "01ROW" } });
    expect(markerMatches(m, { assignedTo: "user_dana" }, RAJ, { assignedTo: ["01ROW"] })).toBe(true);
    // Peers for the OTHER filter do not widen this one.
    expect(markerMatches(m, { assignedTo: "user_dana" }, RAJ, { mentions: ["01ROW"] })).toBe(false);
  });

  it("mentions, given the peers, finds a reply mention", () => {
    const m = annotation({
      replies: [{ author: "Aria", text: "Dana?", mentions: [{ name: "Dana", principalId: "01ROW" }] }],
    });
    expect(markerMatches(m, { mentions: "user_dana" }, RAJ, { mentions: ["01ROW"] })).toBe(true);
  });

  it("without peers an explicit filter is exact, as before", () => {
    const m = annotation({
      assignedTo: { name: "Dana", principalId: "01ROW" },
      mentions: [{ name: "Dana", principalId: "01ROW" }],
    });
    expect(markerMatches(m, { assignedTo: "user_dana" }, RAJ)).toBe(false);
    expect(markerMatches(m, { mentions: "user_dana" }, RAJ)).toBe(false);
    expect(markerMatches(m, { assignedTo: "01ROW", mentions: "01ROW" }, RAJ)).toBe(true);
  });
});

describe("resolveFilterPeers (#1176)", () => {
  it("answers undefined with no resolver, or with no explicit filter", async () => {
    expect(await resolveFilterPeers({ assignedTo: "user_dana" }, undefined)).toBeUndefined();
    const resolve = vi.fn(async () => ["01ROW"]);
    expect(await resolveFilterPeers({}, resolve)).toBeUndefined();
    expect(await resolveFilterPeers({ status: "open" }, resolve)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("skips 'me'", async () => {
    const resolve = vi.fn(async () => ["01ROW"]);
    expect(await resolveFilterPeers({ assignedTo: "me", mentions: "me" }, resolve)).toBeUndefined();
    expect(await resolveFilterPeers({ assignedTo: "me", mentions: "user_dana" }, resolve)).toEqual({
      mentions: ["01ROW"],
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith("user_dana");
  });

  it("resolves the same id named by both filters once", async () => {
    const resolve = vi.fn(async () => ["01ROW"]);
    expect(await resolveFilterPeers({ assignedTo: "user_dana", mentions: "user_dana" }, resolve)).toEqual({
      assignedTo: ["01ROW"],
      mentions: ["01ROW"],
    });
    expect(resolve).toHaveBeenCalledTimes(1);
    const two = vi.fn(async (id: string) => [`peer-of-${id}`]);
    expect(await resolveFilterPeers({ assignedTo: "a", mentions: "b" }, two)).toEqual({
      assignedTo: ["peer-of-a"],
      mentions: ["peer-of-b"],
    });
    expect(two).toHaveBeenCalledTimes(2);
  });

  it("a throwing resolver omits that key, counts it, and never throws", async () => {
    const before = getCount("markers.query.peer_lookup_error");
    const boom = vi.fn(async (id: string) => {
      if (id === "user_dana") throw new Error("registry down");
      return ["01AGENTPRINCIPAL"];
    });
    expect(await resolveFilterPeers({ assignedTo: "user_dana" }, boom)).toBeUndefined();
    expect(await resolveFilterPeers({ assignedTo: "user_dana", mentions: "agent-1" }, boom)).toEqual({
      mentions: ["01AGENTPRINCIPAL"],
    });
    expect(getCount("markers.query.peer_lookup_error")).toBe(before + 2);
  });

  it("drops an empty result", async () => {
    const resolve = vi.fn(async (id: string) => (id === "stranger" ? [] : ["01ROW"]));
    expect(await resolveFilterPeers({ mentions: "stranger" }, resolve)).toBeUndefined();
    expect(await resolveFilterPeers({ assignedTo: "stranger", mentions: "user_dana" }, resolve)).toEqual({
      mentions: ["01ROW"],
    });
  });
});

describe("sweepMarkers honours opts.filterPeers (#1176)", () => {
  function envelope(json: Record<string, unknown>): string {
    return `<!-- @draftmesh${JSON.stringify(json)} -->`;
  }
  const DOC = [
    "# Plan",
    "",
    "Ship it.",
    envelope({
      type: "comment",
      id: "m-row",
      author: "Aria",
      status: "open",
      assignedTo: { name: "Dana", principalId: "01ROW" },
      payload: { text: "Dana, by row id" },
    }),
    envelope({
      type: "comment",
      id: "m-other",
      author: "Aria",
      status: "open",
      assignedTo: { name: "Raj", principalId: "01RAJ" },
      payload: { text: "Raj" },
    }),
    "",
  ].join("\n");
  const source: MarkerSweepSource = {
    async list(): Promise<DocResult<DocListPage>> {
      return { ok: true, value: { docs: [{ path: "plan.md" }], nextCursor: null } };
    },
    async read(path: string): Promise<DocResult<ReadResult>> {
      return { ok: true, value: buildReadResult(path, DOC, "v1") };
    },
  };

  it("finds the row-addressed marker by the WorkOS id only when peers are passed", async () => {
    const ids = async (opts?: Parameters<typeof sweepMarkers>[3]) => {
      const r = await sweepMarkers(source, { assignedTo: "user_dana" }, RAJ, opts);
      if (!r.ok) throw new Error("sweep failed");
      return r.value.items.map((i) => i.marker.id);
    };
    expect(await ids()).toEqual([]);
    expect(await ids({ filterPeers: { assignedTo: ["01ROW"] } })).toEqual(["m-row"]);
    expect(await ids({ filterPeers: { mentions: ["01ROW"] } })).toEqual([]);
  });
});

describe("sweepMarkers carries contextChanged (#741 D13)", () => {
  const QUOTE = "Their redline: 3 months.";
  const PARA = `Our paper: 12 months' fees. ${QUOTE}`;
  function doc(para: string, gone: string): string {
    // c-changed and c-orphan were both stamped against the original text.
    const stamp = (id: string, anchor: string, text: string) =>
      `<!-- @draftmesh${JSON.stringify({
        type: "comment",
        id,
        author: "Elena",
        anchor,
        status: "open",
        payload: { text, blockHash: anchoredBlockHash(`${PARA}\n\nA lone line.\n`, { anchor, spliceByteOffset: 0 }) },
      })} -->`;
    return `${para}\n${stamp("c-changed", QUOTE, "x")}\n\n${gone}\n${stamp("c-orphan", "A lone line.", "y")}\n`;
  }

  it("contextChanged is set on a sweep item whose block changed and never on an orphaned one", async () => {
    const edited = doc(PARA.replace("12", "9"), "Rewritten entirely.");
    const source: MarkerSweepSource = {
      async list(): Promise<DocResult<DocListPage>> {
        return { ok: true, value: { docs: [{ path: "c.md" }], nextCursor: null } };
      },
      async read(path: string): Promise<DocResult<ReadResult>> {
        return { ok: true, value: buildReadResult(path, edited, "v1") };
      },
    };
    const r = await sweepMarkers(source, {}, RAJ);
    if (!r.ok) throw new Error("sweep failed");
    const byId = new Map(r.value.items.map((i) => [i.marker.id, i.marker]));
    expect(byId.get("c-changed")?.contextChanged).toBe(true);
    expect(byId.get("c-orphan")?.orphaned).toBe(true);
    expect(byId.get("c-orphan")?.contextChanged).toBeUndefined();
  });
});

describe("sweepMarkers withVersionId: the page's version is never newer than its enumeration (read_inbox's watermark)", () => {
  const body = (id: string): string =>
    `# Doc\n\nText.\n<!-- @draftmesh${JSON.stringify({ type: "comment", id, author: "Elena", status: "open", payload: { text: "x" } })} -->\n`;

  it("names the caller's seed, never a per-document read's later head", async () => {
    let head = "v1";
    const source: MarkerSweepSource = {
      async list(): Promise<DocResult<DocListPage>> {
        return { ok: true, value: { docs: [{ path: "a.md" }], nextCursor: null } };
      },
      async read(path: string): Promise<DocResult<ReadResult>> {
        // A commit landed between the enumeration and this read.
        head = "v2";
        return { ok: true, value: buildReadResult(path, body("c1"), head) };
      },
    };
    const seeded = await sweepMarkers(source, {}, RAJ, { withVersionId: true, seedVersionId: "v1" });
    if (!seeded.ok) throw new Error("sweep failed");
    expect(seeded.value.versionId).toBe("v1");
    // With no seed and no pinned HEAD, no version is named at all.
    const unseeded = await sweepMarkers(source, {}, RAJ, { withVersionId: true });
    if (!unseeded.ok) throw new Error("sweep failed");
    expect(unseeded.value.versionId).toBeUndefined();
  });

  it("reports the documents it skipped, so a watermark does not advance on a partial page", async () => {
    const source: MarkerSweepSource = {
      async list(): Promise<DocResult<DocListPage>> {
        return { ok: true, value: { docs: [{ path: "a.md" }, { path: "b.md" }], nextCursor: null } };
      },
      async read(path: string): Promise<DocResult<ReadResult>> {
        if (path === "b.md") return { ok: false, error: { code: "payload_too_large" } };
        return { ok: true, value: buildReadResult(path, body("c1"), "v1") };
      },
    };
    const r = await sweepMarkers(source, {}, RAJ, { withVersionId: true, seedVersionId: "v1" });
    if (!r.ok) throw new Error("sweep failed");
    expect(r.value.skippedDocs).toBe(1);
    const plain = await sweepMarkers(source, {}, RAJ);
    if (!plain.ok) throw new Error("sweep failed");
    expect(plain.value).not.toHaveProperty("skippedDocs");
  });
});
