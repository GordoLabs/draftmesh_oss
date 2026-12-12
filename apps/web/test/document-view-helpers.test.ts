// WEB-010: pure-logic tests for the exported document-view helpers.
// node env — these functions touch no DOM.
//
// Stage A (editor rebuild, Task 3.1): the CM6 rebuild has exactly one
// document buffer (no separate rich/code surface), so `saveStatusLabel`
// dropped its `richDirty` parameter — every keystroke is reflected in
// `dirty` synchronously via CM's updateListener, so there is no more
// "unflushed DOM typing" state to track separately. `bytesPreserveUntouched`
// retired: CM6 dispatches are minimal-diff by construction (a byte-fidelity
// guard telemetry counter is no longer needed).

import { describe, it, expect } from "vitest";
import { resolvePendingMarkerReveal, saveStatusLabel } from "../src/ui/document-view";

describe("saveStatusLabel", () => {
  it("maps each (dirty, status) pair to its user-facing string", () => {
    expect(saveStatusLabel(true, "saving")).toBe("Saving…");
    expect(saveStatusLabel(false, "saving")).toBe("Saving…");
    // Task 3.2: stale/reconcile reads "Conflict" — the Global Constraints'
    // enumerated status vocabulary (Saving…/Saved/Unsaved/conflict), never
    // git vocabulary and never the pre-rebuild "Catching up…" copy.
    expect(saveStatusLabel(true, "stale")).toBe("Conflict");
    // WEB-020: a failed save reads "Save failed" — never a false "Saved".
    expect(saveStatusLabel(false, "failed")).toBe("Save failed");
    expect(saveStatusLabel(true, "idle")).toBe("Edited");
    expect(saveStatusLabel(false, "saved")).toBe("Saved");
    // A dirty buffer after a prior save still reads "Edited".
    expect(saveStatusLabel(true, "saved")).toBe("Edited");
    expect(saveStatusLabel(false, "idle")).toBe("");
  });

  it("never emits git vocabulary", () => {
    for (const status of ["idle", "saving", "saved", "stale", "failed"] as const) {
      for (const dirty of [true, false]) {
        expect(saveStatusLabel(dirty, status)).not.toMatch(/commit|branch|merge|oid|sha/i);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Comment deep-link: resolvePendingMarkerReveal
//
// The gating half of `?openWs=&doc=&marker=`, kept pure so every guard is
// testable without CM6 geometry or a mounted editor (same rationale as
// resolvePendingOffsetReveal, whose tests live in command-palette.test.tsx).
// ---------------------------------------------------------------------------

describe("resolvePendingMarkerReveal", () => {
  const WS = "01WSMARKERHELPER000000000";
  const PATH = "guide.md";
  const pending = { ws: WS, path: PATH, markerId: "m-2" };
  const markers = [
    { id: "m-1", spliceByteOffset: 10 },
    { id: "m-2", spliceByteOffset: 20 },
  ];
  // `doc.markers` is the UNFILTERED set; `markers` is the chip list. Where a
  // test doesn't care about the split, the two agree.
  const loaded = { status: "loaded", ws: WS, path: PATH, markers };
  const seed = { key: `${WS}::${PATH}` };

  it("reveals once the doc is loaded, the seed is mounted, and the id is present", () => {
    expect(resolvePendingMarkerReveal(pending, loaded, markers, seed)).toEqual({
      action: "reveal",
      markerId: "m-2",
    });
  });

  it("waits while nothing is pending", () => {
    expect(resolvePendingMarkerReveal(null, loaded, markers, seed)).toEqual({ action: "wait" });
  });

  it("waits while the document is still loading", () => {
    // Crucially NOT "drop": the marker list is empty before the read
    // resolves, and dropping there would discard every deep link that
    // arrives faster than its document.
    expect(resolvePendingMarkerReveal(pending, { status: "loading" }, [], seed)).toEqual({
      action: "wait",
    });
  });

  it("waits while the editor seed lags the read store", () => {
    // The read store flips to "loaded" a render BEFORE the seed effect mounts
    // the new EditorSurface; revealing on that stub render silently no-ops.
    expect(resolvePendingMarkerReveal(pending, loaded, markers, null)).toEqual({ action: "wait" });
    expect(
      resolvePendingMarkerReveal(pending, loaded, markers, { key: `${WS}::other.md` })
    ).toEqual({ action: "wait" });
  });

  it("waits when a DIFFERENT document is open", () => {
    const otherDoc = { status: "loaded", ws: WS, path: "other.md" };
    expect(
      resolvePendingMarkerReveal(pending, otherDoc, markers, { key: `${WS}::other.md` })
    ).toEqual({ action: "wait" });
  });

  it("waits when the SAME path is open in a different workspace", () => {
    // A relative doc path collides across workspaces; without the ws guard
    // this would reveal a comment in a stranger's same-named document.
    const otherWs = { status: "loaded", ws: "01WSOTHER00000000000000AA", path: PATH };
    expect(
      resolvePendingMarkerReveal(pending, otherWs, markers, {
        key: `01WSOTHER00000000000000AA::${PATH}`,
      })
    ).toEqual({ action: "wait" });
  });

  it("DROPS when the marker is absent from the document entirely", () => {
    // The resolved/deleted-comment case: a link outlives the comment. Drop,
    // not wait, so a stale id cannot sit armed and fire against the next
    // document opened.
    const docWithoutIt = { status: "loaded", ws: WS, path: PATH, markers: [markers[0]!] };
    expect(resolvePendingMarkerReveal(pending, docWithoutIt, [markers[0]!], seed)).toEqual({
      action: "drop",
    });
    expect(
      resolvePendingMarkerReveal(pending, { status: "loaded", ws: WS, path: PATH, markers: [] }, [], seed)
    ).toEqual({ action: "drop" });
  });

  it("reports UNANCHORED — not drop — when the marker is in the document but off the chip list", () => {
    // An orphaned comment is filtered out of the chip list (no anchor, so no
    // position to scroll to) yet still renders in the panel's "Orphaned
    // comments" section. Calling that "drop" makes the UI print "no longer in
    // this document" directly above the comment it claims is missing.
    expect(resolvePendingMarkerReveal(pending, loaded, [markers[0]!], seed)).toEqual({
      action: "unanchored",
    });
  });

  it("reports HEADER — not unanchored — for a sign-off marker", () => {
    // Review finding: `currentValidMarkers()` filters on TWO independent
    // predicates (header-only AND orphaned), so "in doc.markers but off the
    // chip list" is not synonymous with orphaned. An approval renders in the
    // document header and is NOT in the "Orphaned comments" section, so the
    // unanchored copy ("it's listed under Orphaned comments") would send the
    // reader to a section that cannot contain it.
    const withSignoff = {
      status: "loaded",
      ws: WS,
      path: PATH,
      markers: [{ id: "m-1", spliceByteOffset: 10 }, { id: "m-2", type: "approval" }],
    };
    expect(resolvePendingMarkerReveal(pending, withSignoff, [markers[0]!], seed)).toEqual({
      action: "header",
    });
  });

  it("reports ASK — not header — for an OPEN approval_request (#333)", () => {
    // Since the ask moved into the Comments panel, the toolbar no longer
    // renders one. Routing an open request to "header" left the linked marker
    // on screen in exactly zero regions: off the chip list, out of the
    // orphaned section, and absent from the header it pointed at.
    const withRequest = {
      status: "loaded",
      ws: WS,
      path: PATH,
      markers: [{ id: "m-2", type: "approval_request", status: "open" }],
    };
    expect(resolvePendingMarkerReveal(pending, withRequest, [], seed)).toEqual({
      action: "ask",
    });
    // A request with no status parses as open (the parser's default), so an
    // absent status must route the same way rather than falling through.
    const noStatus = {
      status: "loaded",
      ws: WS,
      path: PATH,
      markers: [{ id: "m-2", type: "approval_request" }],
    };
    expect(resolvePendingMarkerReveal(pending, noStatus, [], seed)).toEqual({ action: "ask" });
  });

  it("reports HEADER for a RESOLVED approval_request", () => {
    // An answered ask renders nowhere itself — SignoffAsks shows open ones
    // only — and the decision that answered it is in the header, so that is
    // the honest destination.
    const answered = {
      status: "loaded",
      ws: WS,
      path: PATH,
      markers: [{ id: "m-2", type: "approval_request", status: "resolved" }],
    };
    expect(resolvePendingMarkerReveal(pending, answered, [], seed)).toEqual({
      action: "header",
    });
  });

  it("still reports UNANCHORED for a typed comment marker off the chip list", () => {
    // The header case must not swallow the orphaned one: an ordinary comment
    // that carries a `type` is still "unanchored", not "header".
    const withComment = {
      status: "loaded",
      ws: WS,
      path: PATH,
      markers: [{ id: "m-2", type: "comment" }],
    };
    expect(resolvePendingMarkerReveal(pending, withComment, [], seed)).toEqual({
      action: "unanchored",
    });
  });

  it("treats a missing doc.markers as 'absent' rather than throwing", () => {
    // The field is optional so the helper stays callable from tests and from
    // any doc state shape that predates it; absent must mean "can't confirm
    // it's still here", i.e. drop.
    expect(
      resolvePendingMarkerReveal(pending, { status: "loaded", ws: WS, path: PATH }, [], seed)
    ).toEqual({ action: "drop" });
  });

  it("resolves DUPLICATE ids to the first entry in the supplied (offset-sorted) order", () => {
    // Marker ids come from document bytes any editor can write, so duplicates
    // are legal. Resolving against the already-offset-sorted list makes
    // "first match" mean "earliest in the document" rather than "whichever
    // the parser happened to see first".
    const dupes = [
      { id: "dup", spliceByteOffset: 5 },
      { id: "other", spliceByteOffset: 30 },
      { id: "dup", spliceByteOffset: 90 },
    ];
    const decision = resolvePendingMarkerReveal(
      { ws: WS, path: PATH, markerId: "dup" },
      loaded,
      dupes,
      seed
    );
    expect(decision).toEqual({ action: "reveal", markerId: "dup" });
    // The reveal addresses the chip by its 1-based position in this same
    // list, so "first match" must be index 0 — the offset-5 entry.
    expect(dupes.findIndex((m) => m.id === "dup")).toBe(0);
  });

  it("never matches on a prefix or a case variant of the id", () => {
    for (const id of ["m-", "M-2", "m-22", " m-2"]) {
      expect(resolvePendingMarkerReveal({ ws: WS, path: PATH, markerId: id }, loaded, markers, seed))
        .toEqual({ action: "drop" });
    }
  });
});
