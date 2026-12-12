// @vitest-environment jsdom
//
// Issue #250 D5 — "Track as question" must fire at most ONCE per candidate.
//
// The window this closes: tracking is deliberately non-optimistic
// (`document-view.tsx` handleTrackQuestion — "the row moves on the canonical
// read-back"), and `currentQuestionsPage` keeps the PREVIOUS page on screen
// through the refetch, so between the write landing and the next questions
// page arriving the candidate row is still rendered with a live button. A
// second click there does not 412 — it carries the advanced base version — so
// it writes a SECOND `question` marker on the same sentence, which is a
// duplicate in the user's file that nothing later can tell from a deliberate
// one.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { NeedsDeciding } from "../src/ui/needs-deciding";
import type { QuestionCandidate } from "../src/workspaces/questions-store";

afterEach(() => {
  cleanup();
});

const CANDIDATES: QuestionCandidate[] = [
  {
    id: "q-aaa",
    text: "Should we ship on Friday?",
    line: 3,
    spliceByteOffset: 44,
    quote: "Should we ship on Friday?",
    source: "interrogative",
  },
  {
    id: "q-bbb",
    text: "Who owns the runbook?",
    line: 5,
    spliceByteOffset: 92,
    quote: "Who owns the runbook?",
    source: "section",
  },
];

function renderBlock(
  candidates: QuestionCandidate[],
  onTrack: (c: QuestionCandidate) => void
): ReturnType<typeof render> {
  return render(
    <NeedsDeciding
      openQuestions={[] as Annotation[]}
      candidates={candidates}
      renderChip={() => null}
      onTrack={onTrack}
      onDismiss={() => {}}
    />
  );
}

const trackButtons = (): HTMLButtonElement[] =>
  screen
    .getAllByRole("button")
    .filter((b) => /^(Track as question|Tracking…)$/u.test(b.textContent ?? "")) as HTMLButtonElement[];

describe("Track as question fires once per candidate", () => {
  it("a second click in the pre-refetch window writes nothing", () => {
    const onTrack = vi.fn();
    renderBlock(CANDIDATES, onTrack);

    const first = trackButtons()[0] as HTMLButtonElement;
    fireEvent.click(first);
    expect(onTrack).toHaveBeenCalledTimes(1);

    // The row is STILL rendered — that is the whole point; the list only
    // changes when the daemon's next questions page lands.
    const again = trackButtons()[0] as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    fireEvent.click(again);
    expect(onTrack).toHaveBeenCalledTimes(1);
  });

  it("says it is tracking, rather than hiding the row", () => {
    renderBlock(CANDIDATES, () => {});
    fireEvent.click(trackButtons()[0] as HTMLButtonElement);
    expect(screen.getByText("Should we ship on Friday?")).not.toBeNull();
    expect((trackButtons()[0] as HTMLButtonElement).textContent).toBe("Tracking…");
  });

  it("leaves every OTHER candidate clickable", () => {
    const onTrack = vi.fn();
    renderBlock(CANDIDATES, onTrack);

    fireEvent.click(trackButtons()[0] as HTMLButtonElement);
    const second = trackButtons()[1] as HTMLButtonElement;
    expect(second.disabled).toBe(false);
    fireEvent.click(second);
    expect(onTrack).toHaveBeenCalledTimes(2);
    expect(onTrack.mock.calls.map(([c]) => (c as QuestionCandidate).id)).toEqual(["q-aaa", "q-bbb"]);
  });

  it("re-arms when the candidate comes back — a FAILED track is not a dead row forever", () => {
    const onTrack = vi.fn();
    const view = renderBlock(CANDIDATES, onTrack);
    fireEvent.click(trackButtons()[0] as HTMLButtonElement);
    expect((trackButtons()[0] as HTMLButtonElement).disabled).toBe(true);

    // The next questions page drops the tracked row (the success path)…
    view.rerender(
      <NeedsDeciding
        openQuestions={[] as Annotation[]}
        candidates={[CANDIDATES[1] as QuestionCandidate]}
        renderChip={() => null}
        onTrack={onTrack}
        onDismiss={() => {}}
      />
    );
    expect(trackButtons()).toHaveLength(1);

    // …and were it ever to come back, its button is live again rather than
    // stuck disabled on a memory of a click that did not stick.
    view.rerender(
      <NeedsDeciding
        openQuestions={[] as Annotation[]}
        candidates={CANDIDATES}
        renderChip={() => null}
        onTrack={onTrack}
        onDismiss={() => {}}
      />
    );
    const back = trackButtons()[0] as HTMLButtonElement;
    expect(back.disabled).toBe(false);
    fireEvent.click(back);
    expect(onTrack).toHaveBeenCalledTimes(2);
  });
});
