import { describe, expect, it } from "vitest";
import { isCalendarDate, parseMarkers, serializeMarker, tryParseMarkerEnvelope } from "@draftmesh/contracts";
import type { Annotation, ApprovalRequestPayload } from "@draftmesh/contracts";

const REQUEST_MARKER =
  '<!-- @draftmesh{ "type":"approval_request", "id":"r-01J", "author":"Ida Fenn", "principalId":"01H", "principalKind":"user", "timestamp":"2026-08-15T10:00:00.000Z", "status":"open", "assignedTo":{ "name":"Dana Whitfield", "principalId":"01K", "principalKind":"user" }, "payload":{ "contentHash":"sha256:9f2c", "versionId":"a1b2c3d", "note":"Ready for your sign-off" } } -->';

describe("approval_request marker parse", () => {
  it("parses a canonical request marker with its assignee", () => {
    const doc = `Prose line.\n${REQUEST_MARKER}\n`;
    const parsed = parseMarkers(doc);
    expect(parsed.degradedCount).toBe(0);
    expect(parsed.annotations).toHaveLength(1);
    const a = parsed.annotations[0]!;
    expect(a.type).toBe("approval_request");
    expect(a.author).toBe("Ida Fenn");
    expect(a.assignedTo?.name).toBe("Dana Whitfield");
    expect(a.assignedTo?.principalId).toBe("01K");
    const p = a.payload as ApprovalRequestPayload;
    expect(p.contentHash).toBe("sha256:9f2c");
    expect(p.versionId).toBe("a1b2c3d");
    expect(p.note).toBe("Ready for your sign-off");
  });

  it("accepts a payload carrying only a note (fields are optional so foreign markers survive)", () => {
    const result = tryParseMarkerEnvelope({
      type: "approval_request",
      id: "r-1",
      payload: { note: "please review" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const p = result.value.payload as ApprovalRequestPayload;
      expect(p.note).toBe("please review");
      expect(p.contentHash).toBeUndefined();
    }
  });

  it("accepts an empty payload", () => {
    expect(tryParseMarkerEnvelope({ type: "approval_request", id: "r-2", payload: {} }).ok).toBe(true);
  });

  it("degrades a request whose contentHash is junk", () => {
    const doc =
      '<!-- @draftmesh{ "type":"approval_request", "id":"r-3", "payload":{ "contentHash":42 } } -->\nProse.\n';
    const parsed = parseMarkers(doc);
    expect(parsed.annotations).toHaveLength(0);
    expect(parsed.degradedCount).toBe(1);
  });

  it("degrades a request whose contentHash is the empty string", () => {
    expect(
      tryParseMarkerEnvelope({ type: "approval_request", id: "r-4", payload: { contentHash: "" } }).ok
    ).toBe(false);
  });

  it("degrades a request whose note is not a string", () => {
    expect(
      tryParseMarkerEnvelope({ type: "approval_request", id: "r-5", payload: { note: ["x"] } }).ok
    ).toBe(false);
  });

  it("round-trips through serializeMarker including assignedTo", () => {
    const annotation: Annotation = {
      type: "approval_request",
      id: "r-6",
      author: "Ida Fenn",
      principalId: "01H",
      principalKind: "user",
      timestamp: "2026-08-15T10:00:00.000Z",
      status: "open",
      replies: [],
      assignedTo: { name: "Dana Whitfield", principalId: "01K", principalKind: "user" },
      payload: { contentHash: "sha256:bb", versionId: "deadbeef", note: "sign off please" },
      spliceByteOffset: 0,
    };
    const ser = serializeMarker(annotation);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    const reparsed = parseMarkers(ser.marker + "\n");
    expect(reparsed.degradedCount).toBe(0);
    expect(reparsed.annotations).toHaveLength(1);
    const back = reparsed.annotations[0]!;
    expect(back.type).toBe("approval_request");
    expect(back.assignedTo).toEqual(annotation.assignedTo);
    expect(back.payload).toEqual(annotation.payload);
  });

  // Issue #469: the optional sign-off due date — a calendar day, or the marker
  // fails validation like any other malformed payload field.
  it("accepts and round-trips a calendar-date dueDate", () => {
    const result = tryParseMarkerEnvelope({
      type: "approval_request",
      id: "r-7",
      payload: { note: "by Thursday", dueDate: "2026-10-01" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.value.payload as ApprovalRequestPayload).dueDate).toBe("2026-10-01");
    const ser = serializeMarker({ ...result.value, spliceByteOffset: 0 } as Annotation);
    expect(ser.ok).toBe(true);
    if (!ser.ok) return;
    // Inside the ordinary envelope: another editor sees one HTML comment.
    expect(ser.marker.startsWith("<!--")).toBe(true);
    expect(ser.marker.endsWith("-->")).toBe(true);
    const back = parseMarkers(`${ser.marker}\n`).annotations[0]!;
    expect((back.payload as ApprovalRequestPayload).dueDate).toBe("2026-10-01");
  });

  it("degrades a request whose dueDate is not a real calendar date", () => {
    for (const dueDate of ["2026-02-30", "2026-00-10", "2026-10-32", "2026-1-01", "10/01/2026", "", 20261001]) {
      const result = tryParseMarkerEnvelope({ type: "approval_request", id: "r-8", payload: { dueDate } });
      expect(result.ok, String(dueDate)).toBe(false);
    }
  });

  it("isCalendarDate knows leap years", () => {
    expect(isCalendarDate("2028-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-29")).toBe(false);
    expect(isCalendarDate("2000-02-29")).toBe(true);
    expect(isCalendarDate("2100-02-29")).toBe(false);
  });
});
