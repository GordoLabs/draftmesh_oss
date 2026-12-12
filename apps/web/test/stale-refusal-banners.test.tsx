// @vitest-environment jsdom
//
// Issue #1582: a stale write's refusal now names who moved the document, in
// the host's own `message`. The desktop banners render that message verbatim
// (never re-derived), so the sentence reaches the user with no client copy.
// These pin that the verbatim render holds for the new sentences, and that an
// envelope without the new fields still says what it said before.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { isErrorEnvelope, staleRefusalMessage, type ErrorEnvelope } from "@draftmesh/contracts";
import { MarkerStaleBanner, SaveFailureBanner } from "../src/ui/document-view/banners";

afterEach(cleanup);

const MOVED_BY = { name: "Maya Chen", kind: "human" as const, versionId: "V8", at: "2026-11-20T15:00:00.000Z" };

function envelope(over: Partial<ErrorEnvelope> = {}): ErrorEnvelope {
  return {
    code: "precondition_failed",
    action: "repull_reapply",
    retryable: false,
    message: staleRefusalMessage({ staleReason: "document_moved", movedBy: MOVED_BY }),
    staleReason: "document_moved",
    currentVersionId: "V9",
    movedBy: MOVED_BY,
    ...over,
  };
}

describe("desktop stale banners render the host's sentence verbatim (#1582)", () => {
  it("the envelope with the new fields is still an ErrorEnvelope", () => {
    expect(isErrorEnvelope(envelope())).toBe(true);
  });

  it("the marker stale banner names the mover", () => {
    render(<MarkerStaleBanner failure={{ kind: "envelope", envelope: envelope() }} onRetry={() => {}} />);
    expect(screen.getByText("Maya Chen changed this document since you loaded it.")).toBeTruthy();
  });

  it("the save failure banner names the mover", () => {
    render(<SaveFailureBanner failure={{ kind: "envelope", envelope: envelope() }} onRetry={() => {}} />);
    expect(screen.getByText("Maya Chen changed this document since you loaded it.")).toBeTruthy();
  });

  it("an unknown base reads the host's base_unknown sentence", () => {
    const message = staleRefusalMessage({ staleReason: "base_unknown" });
    const { movedBy: _drop, ...rest } = envelope({ staleReason: "base_unknown", message });
    render(<MarkerStaleBanner failure={{ kind: "envelope", envelope: rest }} onRetry={() => {}} />);
    expect(
      screen.getByText(
        "The base version sent with this change is not a version of this workspace, so it could not be checked."
      )
    ).toBeTruthy();
  });

  it("an envelope from an older host (no new fields) reads as before", () => {
    const old: ErrorEnvelope = {
      code: "precondition_failed",
      action: "repull_reapply",
      retryable: false,
      message: "This document changed since you loaded it",
    };
    render(<MarkerStaleBanner failure={{ kind: "envelope", envelope: old }} onRetry={() => {}} />);
    expect(screen.getByText("This document changed since you loaded it")).toBeTruthy();
  });
});
