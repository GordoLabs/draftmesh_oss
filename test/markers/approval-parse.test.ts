import { describe, expect, it } from "vitest";
import { parseMarkers, serializeMarker, tryParseMarkerEnvelope } from "@draftmesh/contracts";
import type { Annotation, ApprovalPayload } from "@draftmesh/contracts";

const APPROVAL_MARKER =
  '<!-- @draftmesh{ "type":"approval", "id":"a-01J", "author":"Dana Whitfield", "principalId":"01H", "principalKind":"user", "timestamp":"2026-07-16T10:00:00.000Z", "status":"open", "payload":{ "decision":"approved", "contentHash":"sha256:9f2c", "versionId":"a1b2c3d", "note":"LGTM" } } -->';

describe("approval marker parse (feat-2026-07-16-signoff)", () => {
  it("parses a canonical approval marker", () => {
    const doc = `Prose line.\n${APPROVAL_MARKER}\n`;
    const parsed = parseMarkers(doc);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations).toHaveLength(1);
    const a = parsed.annotations[0]!;
    expect(a.type).toBe("approval");
    expect(a.author).toBe("Dana Whitfield");
    expect(a.principalId).toBe("01H");
    const p = a.payload as ApprovalPayload;
    expect(p.decision).toBe("approved");
    expect(p.contentHash).toBe("sha256:9f2c");
    expect(p.versionId).toBe("a1b2c3d");
    expect(p.note).toBe("LGTM");
  });

  it("parses changes_requested; versionId and note are optional", () => {
    const result = tryParseMarkerEnvelope({
      type: "approval",
      id: "a-1",
      payload: { decision: "changes_requested", contentHash: "sha256:aa" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect((result.value.payload as ApprovalPayload).decision).toBe("changes_requested");
    }
  });

  it("degrades an approval missing contentHash (AC10: treated as no approval)", () => {
    const doc = '<!-- @draftmesh{ "type":"approval", "id":"a-2", "payload":{ "decision":"approved" } } -->\nProse.\n';
    const parsed = parseMarkers(doc);
    expect(parsed.annotations).toHaveLength(0);
    expect(parsed.degradedCount).toBe(1);
  });

  it("degrades an approval with an unknown decision", () => {
    const result = tryParseMarkerEnvelope({
      type: "approval",
      id: "a-3",
      payload: { decision: "maybe", contentHash: "sha256:aa" },
    });
    expect(result.ok).toBe(false);
  });

  it("round-trips through serializeMarker", () => {
    const annotation: Annotation = {
      type: "approval",
      id: "a-4",
      author: "Dana Whitfield",
      principalId: "01H",
      principalKind: "user",
      timestamp: "2026-07-16T10:00:00.000Z",
      status: "open",
      replies: [],
      payload: { decision: "approved", contentHash: "sha256:bb", versionId: "deadbeef" },
      spliceByteOffset: 0,
    };
    const ser = serializeMarker(annotation);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    const reparsed = parseMarkers(ser.marker + "\n");
    expect(reparsed.annotations).toHaveLength(1);
    const back = reparsed.annotations[0]!;
    expect(back.type).toBe("approval");
    expect((back.payload as ApprovalPayload).contentHash).toBe("sha256:bb");
  });

  // Issue #887 spec D10.2: the reviewer-seat stamp lives in the payload.
  describe("seat stamp (D10.2)", () => {
    const REVIEWER_MARKER =
      '<!-- @draftmesh{"type":"approval","id":"a-r1","author":"Rae Reviewer","principalId":"01R","principalKind":"user","timestamp":"2026-10-05T10:00:00.000Z","status":"open","payload":{"decision":"approved","contentHash":"sha256:cc","versionId":"c0ffee","seat":"reviewer"}} -->';

    it("keeps seat:'reviewer' on parse", () => {
      const parsed = parseMarkers(`Prose.\n${REVIEWER_MARKER}\n`);
      expect(parsed.degradedCount).toBe(0);
      expect(parsed.annotations).toHaveLength(1);
      const p = parsed.annotations[0]!.payload as ApprovalPayload;
      expect(p.seat).toBe("reviewer");
      expect(p.decision).toBe("approved");
    });

    it("leaves seat absent on an unstamped (author / pre-change) approval", () => {
      const parsed = parseMarkers(`${APPROVAL_MARKER}\n`);
      const p = parsed.annotations[0]!.payload as ApprovalPayload;
      expect(p.seat).toBeUndefined();
      expect("seat" in p).toBe(false);
    });

    it("round-trips through serialize + parse byte-for-byte", () => {
      const parsed = parseMarkers(`${REVIEWER_MARKER}\n`);
      expect(parsed.annotations).toHaveLength(1);
      const ser = serializeMarker(parsed.annotations[0]!);
      expect(ser.ok).toBe(true);
      if (!ser.ok) return;
      expect(ser.marker).toBe(REVIEWER_MARKER);
      const again = parseMarkers(`${ser.marker}\n`);
      expect((again.annotations[0]!.payload as ApprovalPayload).seat).toBe("reviewer");
      const ser2 = serializeMarker(again.annotations[0]!);
      expect(ser2.ok && ser2.marker).toBe(REVIEWER_MARKER);
    });

    it("rejects seat:'author' and a non-string seat", () => {
      for (const seat of ["author", 1, null, "", "Reviewer"]) {
        const result = tryParseMarkerEnvelope({
          type: "approval",
          id: "a-bad",
          payload: { decision: "approved", contentHash: "sha256:aa", seat },
        });
        expect(result.ok, `seat=${JSON.stringify(seat)}`).toBe(false);
        if (!result.ok) expect(result.error).toMatch(/payload\.seat/);
      }
    });

    it("a marker with a bad seat degrades in a document rather than parsing", () => {
      const doc = '<!-- @draftmesh{"type":"approval","id":"a-b2","payload":{"decision":"approved","contentHash":"sha256:aa","seat":"author"}} -->\n';
      const parsed = parseMarkers(doc);
      expect(parsed.annotations).toHaveLength(0);
      expect(parsed.degradedCount).toBe(1);
    });

    it("keeps seat on changes_requested too", () => {
      const result = tryParseMarkerEnvelope({
        type: "approval",
        id: "a-cr",
        payload: { decision: "changes_requested", contentHash: "sha256:aa", seat: "reviewer" },
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect((result.value.payload as ApprovalPayload).seat).toBe("reviewer");
    });
  });
});
