// @vitest-environment jsdom
//
// Epic #406: the sentence under an empty Comments list, one arm per filter.
//
// Asserted here rather than through the panel because the head gates each chip
// on `count > 0` and the clamp falls a zeroed filter back to "open" — so most
// of these arms cannot be reached by clicking, by construction. They exist so
// that a list and its count disagreeing (a transient during a marker op, a
// future filter whose predicate is not the counter's) never prints a sentence
// that is false about the document.

import { describe, expect, it } from "vitest";
import { COMMENT_HOW_TO_BUTTON_ONLY, threadFilterEmptyCopy } from "../src/ui/comments-empty-copy";

describe("threadFilterEmptyCopy", () => {
  it("answers the question the reader asked, per filter", () => {
    // Each one is about the FILTER, never about the document: "No comments
    // yet" under a "Mine" chip would be a confident false statement.
    expect(threadFilterEmptyCopy("needs", false)).toBe(
      "Everything addressed to you is answered."
    );
    expect(threadFilterEmptyCopy("mine", false)).toBe("Nothing you started is still open.");
    expect(threadFilterEmptyCopy("questions", false)).toBe("No open questions.");
  });

  it("says what the filter means even on a document with nothing in it at all", () => {
    // `documentIsEmpty` must not leak the "write one" invitation into a
    // filtered view — the reader has not been shown everything.
    expect(threadFilterEmptyCopy("needs", true)).toBe("Everything addressed to you is answered.");
    expect(threadFilterEmptyCopy("mine", true)).toBe("Nothing you started is still open.");
    expect(threadFilterEmptyCopy("questions", true)).toBe("No open questions.");
  });

  it("distinguishes 'finished' from 'empty' for the unfiltered views", () => {
    // A document whose threads were all resolved is FINISHED, and saying "No
    // comments yet" about it would be wrong in the one direction that matters:
    // it denies work that happened.
    expect(threadFilterEmptyCopy("open", false)).toBe("Nothing open on this document.");
    expect(threadFilterEmptyCopy("all", false)).toBe("Nothing open on this document.");

    // A document nobody has commented on keeps the original sentence AND its
    // "here is how you make one" half — that really is the next act.
    expect(threadFilterEmptyCopy("open", true, "⌘⌥M")).toBe(
      "No comments yet. Select text and choose Comment, or press ⌘⌥M."
    );
    expect(threadFilterEmptyCopy("all", true, "⌘⌥M")).toBe(
      "No comments yet. Select text and choose Comment, or press ⌘⌥M."
    );
  });

  it("names Comment and the shortcut when the viewer can comment", () => {
    // #605: the label is interpolated, so each platform reads its own chord.
    expect(threadFilterEmptyCopy("open", true, "Ctrl+Alt+M")).toBe(
      "No comments yet. Select text and choose Comment, or press Ctrl+Alt+M."
    );
    // A non-empty document is unaffected by the label.
    expect(threadFilterEmptyCopy("open", false, "Ctrl+Alt+M")).toBe("Nothing open on this document.");
  });

  it("names the button alone where Comment works but the chord does not (an HTML doc)", () => {
    expect(threadFilterEmptyCopy("open", true, COMMENT_HOW_TO_BUTTON_ONLY)).toBe(
      "No comments yet. Select text and choose Comment."
    );
  });

  it("says only No comments yet. when no label is given", () => {
    // A viewer who cannot comment gets no instructions that won't work.
    expect(threadFilterEmptyCopy("open", true)).toBe("No comments yet.");
    expect(threadFilterEmptyCopy("all", true, null)).toBe("No comments yet.");
  });
});
