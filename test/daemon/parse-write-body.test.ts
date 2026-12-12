/**
 * Unit tests for tryParseWriteBody — optional identity fields (author,
 * principalKind, principalId) mirroring the marker path's validation
 * (isValidPrincipalField + PRINCIPAL_KINDS), additive to the legacy
 * { content, baseVersionId } wire body.
 */

import { describe, expect, it } from "vitest";
import {
  tryParseWriteBody,
  tryParseAddMarkerBody,
  tryParsePatchMarkerBody,
  tryParseMarkersQuery,
} from "@draftmesh/daemon/parse";

const LEGACY_BODY = { content: "x", baseVersionId: "v1" } as const;

describe("tryParseWriteBody — legacy body forward-compat", () => {
  it("parses the legacy { content, baseVersionId } body ok with no identity keys", () => {
    const result = tryParseWriteBody(LEGACY_BODY);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.content).toBe("x");
      expect(result.value.baseVersionId).toBe("v1");
      expect("author" in result.value).toBe(false);
      expect("principalKind" in result.value).toBe(false);
      expect("principalId" in result.value).toBe(false);
    }
  });
});

describe("tryParseWriteBody — optional identity fields (accept)", () => {
  it("accepts author: null", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, author: null });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.author).toBeNull();
    }
  });

  it("accepts author: 'Aria'", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, author: "Aria" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.author).toBe("Aria");
    }
  });

  it("accepts principalKind: 'agent'", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, principalKind: "agent" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.principalKind).toBe("agent");
    }
  });

  it("accepts principalId: 'agent-01'", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, principalId: "agent-01" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.principalId).toBe("agent-01");
    }
  });

  it("accepts all three identity fields together", () => {
    const result = tryParseWriteBody({
      ...LEGACY_BODY,
      author: "Aria",
      principalKind: "agent",
      principalId: "agent-01",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.author).toBe("Aria");
      expect(result.value.principalKind).toBe("agent");
      expect(result.value.principalId).toBe("agent-01");
    }
  });
});

describe("tryParseWriteBody — optional identity fields (reject)", () => {
  it("rejects author containing a newline (control-char / git-author injection defense)", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, author: "a\nb" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/author/i);
    }
  });

  it("rejects principalId containing a newline (control-char / git-author injection defense)", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, principalId: "a\nb" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalId/i);
    }
  });

  it("rejects author over 512 chars", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, author: "a".repeat(513) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/author/i);
    }
  });

  it("rejects principalId over 512 chars", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, principalId: "a".repeat(513) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalId/i);
    }
  });

  it("rejects principalId = '' (empty string)", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, principalId: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalId/i);
    }
  });

  it("rejects principalKind: 'root' (not in enum)", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, principalKind: "root" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalKind/i);
    }
  });

  it("rejects an unknown key (additionalProperties:false preserved)", () => {
    const result = tryParseWriteBody({ ...LEGACY_BODY, foo: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/unknown key/i);
    }
  });
});

describe("mentions/assignedTo body fields", () => {
  const addBase = {
    baseVersionId: "v1", type: "comment",
    anchor: { quote: "q", spliceByteOffset: 0 },
    payload: { text: "hi" },
  };

  it("accepts add body with mentions and assignedTo", () => {
    const r = tryParseAddMarkerBody({
      ...addBase,
      mentions: [{ name: "Maya", principalId: "01H", principalKind: "user" }],
      assignedTo: { name: "review-bot", principalKind: "agent" },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.mentions).toEqual([{ name: "Maya", principalId: "01H", principalKind: "user" }]);
    expect(r.value.assignedTo).toEqual({ name: "review-bot", principalKind: "agent" });
  });

  it("rejects add body with malformed ref (strict at HTTP boundary)", () => {
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "" }] }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "X", bogus: 1 }] }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, mentions: "Maya" }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, assignedTo: { principalId: "01H" } }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, assignedTo: null }).ok).toBe(false); // null only valid on PATCH
  });

  it("accepts type approval_request but still refuses approval (decisions are POST /approvals-only)", () => {
    const asType = (type: string) => ({ ...addBase, type, payload: { note: "sign off please" } });
    expect(tryParseAddMarkerBody(asType("approval_request")).ok).toBe(true);
    expect(tryParseAddMarkerBody(asType("approval")).ok).toBe(false);
  });

  it("rejects control characters / oversize in ref fields", () => {
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "a\nb" }] }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "x".repeat(513) }] }).ok).toBe(false);
  });

  it("accepts patch addReply with mentions", () => {
    const r = tryParsePatchMarkerBody({
      baseVersionId: "v1",
      addReply: { text: "ping", mentions: [{ name: "Dana" }] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.addReply!.mentions).toEqual([{ name: "Dana" }]);
  });

  it("accepts patch assignedTo set and clear, counts as an operation", () => {
    const set = tryParsePatchMarkerBody({ baseVersionId: "v1", assignedTo: { name: "Maya" } });
    expect(set.ok).toBe(true);
    if (set.ok) expect(set.value.assignedTo).toEqual({ name: "Maya" });

    const clear = tryParsePatchMarkerBody({ baseVersionId: "v1", assignedTo: null });
    expect(clear.ok).toBe(true);
    if (clear.ok) expect(clear.value.assignedTo).toBeNull();
  });

  it("rejects patch with malformed assignedTo", () => {
    expect(tryParsePatchMarkerBody({ baseVersionId: "v1", assignedTo: "Maya" }).ok).toBe(false);
  });
});

describe("group refs in mentions (comment-mentions spec 2026-08-30)", () => {
  const addBase = {
    baseVersionId: "v1", type: "comment",
    anchor: { quote: "q", spliceByteOffset: 0 },
    payload: { text: "hi" },
  };

  it("accepts a group ref in add mentions and in patch addReply mentions", () => {
    const add = tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "Legal", groupId: "01GRP" }] });
    expect(add.ok).toBe(true);
    if (add.ok) expect(add.value.mentions).toEqual([{ name: "Legal", groupId: "01GRP" }]);

    const patch = tryParsePatchMarkerBody({
      baseVersionId: "v1",
      addReply: { text: "ping", mentions: [{ name: "Docs", groupId: "01GRP2" }] },
    });
    expect(patch.ok).toBe(true);
    if (patch.ok) expect(patch.value.addReply!.mentions).toEqual([{ name: "Docs", groupId: "01GRP2" }]);
  });

  it("rejects a ref combining groupId with principalId/principalKind (XOR, strict)", () => {
    expect(tryParseAddMarkerBody({
      ...addBase, mentions: [{ name: "Legal", groupId: "01GRP", principalId: "01H" }],
    }).ok).toBe(false);
    expect(tryParseAddMarkerBody({
      ...addBase, mentions: [{ name: "Legal", groupId: "01GRP", principalKind: "user" }],
    }).ok).toBe(false);
  });

  it("rejects an empty / control-char / oversize groupId", () => {
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "Legal", groupId: "" }] }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "Legal", groupId: "a\nb" }] }).ok).toBe(false);
    expect(tryParseAddMarkerBody({ ...addBase, mentions: [{ name: "Legal", groupId: "x".repeat(513) }] }).ok).toBe(false);
  });

  it("rejects a group ref in assignedTo on both add and patch", () => {
    expect(tryParseAddMarkerBody({ ...addBase, assignedTo: { name: "Legal", groupId: "01GRP" } }).ok).toBe(false);
    expect(tryParsePatchMarkerBody({ baseVersionId: "v1", assignedTo: { name: "Legal", groupId: "01GRP" } }).ok).toBe(false);
  });
});

describe("tryParseMarkersQuery", () => {
  it("parses all supported params", () => {
    const r = tryParseMarkersQuery(new URLSearchParams("assignedTo=me&mentions=01H&status=open&type=question"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({ assignedTo: "me", mentions: "01H", status: "open", type: "question" });
  });

  it("accepts empty param set", () => {
    const r = tryParseMarkersQuery(new URLSearchParams(""));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({});
  });

  it("rejects unknown params and bad enum values", () => {
    expect(tryParseMarkersQuery(new URLSearchParams("bogus=1")).ok).toBe(false);
    expect(tryParseMarkersQuery(new URLSearchParams("status=closed")).ok).toBe(false);
    expect(tryParseMarkersQuery(new URLSearchParams("type=note")).ok).toBe(false);
    expect(tryParseMarkersQuery(new URLSearchParams("assignedTo=")).ok).toBe(false);
  });

  it("accepts type=approval_request", () => {
    const r = tryParseMarkersQuery(new URLSearchParams("type=approval_request"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.type).toBe("approval_request");
  });

  it("accepts type=approval even though a decision cannot be created here", () => {
    const r = tryParseMarkersQuery(new URLSearchParams("type=approval"));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.type).toBe("approval");
  });
});

describe("patch editReply / withdrawReply (#1188)", () => {
  it("parses editReply with and without mentions, and withdrawReply", () => {
    const edit = tryParsePatchMarkerBody({
      baseVersionId: "v1",
      editReply: { replyId: "r-01ABC", text: "Better words", mentions: [{ name: "Dana", principalId: "01D" }] },
    });
    expect(edit.ok).toBe(true);
    if (edit.ok) {
      expect(edit.value).toEqual({
        baseVersionId: "v1",
        editReply: { replyId: "r-01ABC", text: "Better words", mentions: [{ name: "Dana", principalId: "01D" }] },
      });
    }
    const bare = tryParsePatchMarkerBody({ baseVersionId: "v1", editReply: { replyId: "r-01ABC", text: "x" } });
    expect(bare.ok && bare.value.editReply).toEqual({ replyId: "r-01ABC", text: "x" });

    const withdraw = tryParsePatchMarkerBody({ baseVersionId: "v1", withdrawReply: { replyId: "r-01ABC" } });
    expect(withdraw.ok && withdraw.value).toEqual({ baseVersionId: "v1", withdrawReply: { replyId: "r-01ABC" } });
  });

  it("either field alone satisfies the at-least-one rule", () => {
    expect(tryParsePatchMarkerBody({ baseVersionId: "v1", editReply: { replyId: "r-1", text: "x" } }).ok).toBe(true);
    expect(tryParsePatchMarkerBody({ baseVersionId: "v1", withdrawReply: { replyId: "r-1" } }).ok).toBe(true);
    expect(tryParsePatchMarkerBody({ baseVersionId: "v1" }).ok).toBe(false);
  });

  it("refuses combining either with any other mutation, or with each other", () => {
    const edit = { replyId: "r-1", text: "x" };
    const withdraw = { replyId: "r-1" };
    const others: Record<string, unknown>[] = [
      { addReply: { text: "hi" } },
      { status: "resolved" },
      { payload: { text: "p" } },
      { assignedTo: { name: "Maya" } },
      { assignedTo: null },
      { action: "reject" },
      { action: "reject", reason: "no" },
    ];
    for (const other of others) {
      for (const op of [{ editReply: edit }, { withdrawReply: withdraw }]) {
        const r = tryParsePatchMarkerBody({ baseVersionId: "v1", ...op, ...other });
        expect(r.ok, JSON.stringify(other)).toBe(false);
      }
    }
    expect(tryParsePatchMarkerBody({ baseVersionId: "v1", editReply: edit, withdrawReply: withdraw }).ok).toBe(false);
  });

  it("refuses unknown sub-keys, including any author field on the wire", () => {
    for (const key of ["author", "principalId", "principalKind", "timestamp", "id"]) {
      expect(
        tryParsePatchMarkerBody({ baseVersionId: "v1", editReply: { replyId: "r-1", text: "x", [key]: "v" } }).ok
      ).toBe(false);
      expect(tryParsePatchMarkerBody({ baseVersionId: "v1", withdrawReply: { replyId: "r-1", [key]: "v" } }).ok).toBe(
        false
      );
    }
  });

  it("refuses malformed shapes", () => {
    const bad: unknown[] = [
      { editReply: "r-1" },
      { editReply: { text: "x" } },
      { editReply: { replyId: "", text: "x" } },
      { editReply: { replyId: 7, text: "x" } },
      { editReply: { replyId: "r-1" } },
      { editReply: { replyId: "r-1", text: 3 } },
      { editReply: { replyId: "r-1", text: "x", mentions: "Maya" } },
      { editReply: { replyId: "r-1", text: "x", mentions: [{ name: "X", bogus: 1 }] } },
      { withdrawReply: null },
      { withdrawReply: {} },
      { withdrawReply: { replyId: "" } },
    ];
    for (const body of bad) {
      expect(tryParsePatchMarkerBody({ baseVersionId: "v1", ...(body as object) }).ok, JSON.stringify(body)).toBe(false);
    }
  });
});
