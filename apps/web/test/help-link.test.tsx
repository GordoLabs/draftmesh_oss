// @vitest-environment jsdom
//
// Epic #406 Phase 3, shared seam 1 — the Help deep-link.
//
// Covered:
//   1. The link renders the default label and an accessible name carrying the
//      topic's TITLE (not its id).
//   2. Clicking it dispatches HELP_OPEN_EVENT with the topic id.
//   3. openHelpTopic dispatches the same event without a link.
//   4. An unknown id is a COMPILE error, not a runtime fallback.
//   5. The hand-written id union cannot drift from HELP_TOPICS.
//   6. accessibleName="label" (issue #767) leads with the visible label.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELP_TOPICS } from "../src/help";
import {
  ALL_HELP_TOPIC_IDS,
  HELP_OPEN_EVENT,
  HelpLink,
  openHelpTopic,
  type HelpOpenDetail,
} from "../src/ui/help-link";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Collect every HELP_OPEN_EVENT detail dispatched while `run` executes. */
function captureTopics(run: () => void): HelpTopicIdLike[] {
  const seen: HelpTopicIdLike[] = [];
  const listener = (event: Event): void => {
    seen.push((event as CustomEvent<HelpOpenDetail>).detail.topicId);
  };
  window.addEventListener(HELP_OPEN_EVENT, listener);
  try {
    run();
  } finally {
    window.removeEventListener(HELP_OPEN_EVENT, listener);
  }
  return seen;
}

type HelpTopicIdLike = (typeof ALL_HELP_TOPIC_IDS)[number];

describe("HelpLink", () => {
  it('renders "Help" and names the topic by TITLE in its accessible name', () => {
    render(<HelpLink topicId="comments-and-review" />);

    // The visible label stays short; the destination lives in the aria-label.
    const link = screen.getByRole("button", { name: "Help: Comments & review" });
    expect(link.textContent).toBe("Help");
    expect(link.getAttribute("type")).toBe("button");
  });

  it("takes a custom label without changing the accessible name", () => {
    render(<HelpLink topicId="roles-and-policy" label="What can each role do?" />);

    const link = screen.getByRole("button", { name: "Help: People, roles and policy" });
    expect(link.textContent).toBe("What can each role do?");
  });

  it("carries the shared 24px hit-slop class, with or without a caller className (#778)", () => {
    render(<HelpLink topicId="comments-and-review" />);
    expect(screen.getByRole("button", { name: "Help: Comments & review" }).classList).toContain(
      "dm-hit-target"
    );
    cleanup();
    render(<HelpLink topicId="roles-and-policy" className="shrink-0" />);
    const link = screen.getByRole("button", { name: "Help: People, roles and policy" });
    expect(link.classList).toContain("dm-hit-target");
    expect(link.classList).toContain("shrink-0");
  });

  it("appends className to the base classes rather than replacing them", () => {
    render(<HelpLink topicId="getting-started" className="ml-auto" />);

    const classes = screen.getByRole("button", { name: "Help: Getting started" }).className;
    expect(classes).toContain("ml-auto");
    // The quiet 12px treatment survives — a caller adding a margin must not
    // silently restyle the link.
    expect(classes).toContain("text-[12px]");
  });

  it('accessibleName="label" leads the accessible name with the visible label (#767)', () => {
    render(
      <HelpLink topicId="workspaces-and-sync" label="How export works" accessibleName="label" />
    );

    const link = screen.getByRole("button", {
      name: "How export works (Help: Workspaces, storage and export)",
    });
    expect(link.textContent).toBe("How export works");
    expect(link.classList).toContain("dm-hit-target");
    const seen = captureTopics(() => {
      fireEvent.click(link);
    });
    expect(seen).toEqual(["workspaces-and-sync"]);
  });

  it('accessibleName="topic" is the default contract, spelled out', () => {
    render(<HelpLink topicId="roles-and-policy" label="What can each role do?" accessibleName="topic" />);
    expect(screen.getByRole("button", { name: "Help: People, roles and policy" }).textContent).toBe(
      "What can each role do?"
    );
  });

  it("dispatches HELP_OPEN_EVENT with the topic id when clicked", () => {
    render(<HelpLink topicId="ai-assistants" />);
    const link = screen.getByRole("button", { name: "Help: Agents" });

    const seen = captureTopics(() => {
      fireEvent.click(link);
    });

    expect(seen).toEqual(["ai-assistants"]);
  });
});

describe("openHelpTopic", () => {
  it("dispatches the event on window with the id in detail", () => {
    const seen = captureTopics(() => {
      openHelpTopic("roles-and-policy");
    });

    expect(seen).toEqual(["roles-and-policy"]);
  });

  it("is a no-op rather than a throw when nothing is listening", () => {
    expect(() => {
      openHelpTopic("supported-files");
    }).not.toThrow();
  });

  it("refuses an unknown topic at COMPILE time, not with a runtime fallback", () => {
    // If HelpTopicId ever widens to `string` (e.g. by deriving it from
    // HELP_TOPICS, whose `id` is typed `string`), this directive becomes an
    // unused @ts-expect-error and `pnpm typecheck` fails — which is the point.
    // @ts-expect-error "no-such-topic" is not a HelpTopicId
    expect(() => openHelpTopic("no-such-topic")).not.toThrow();
  });
});

describe("ALL_HELP_TOPIC_IDS", () => {
  // The union in help-link.tsx is hand-written because HELP_TOPICS is annotated
  // `readonly HelpTopic[]` with `id: string`. These two assertions are the
  // drift guard that annotation costs us: a topic added, removed or renamed in
  // the guide turns this red.
  it("lists exactly the ids HELP_TOPICS carries, in order", () => {
    expect([...ALL_HELP_TOPIC_IDS]).toEqual(HELP_TOPICS.map((topic) => topic.id));
  });

  it("has no id the guide does not have, and misses none", () => {
    const declared = new Set<string>(ALL_HELP_TOPIC_IDS);
    const actual = new Set(HELP_TOPICS.map((topic) => topic.id));
    for (const id of actual) expect(declared.has(id)).toBe(true);
    for (const id of declared) expect(actual.has(id)).toBe(true);
  });

  it("names a topic title for every id it declares", () => {
    for (const id of ALL_HELP_TOPIC_IDS) {
      cleanup();
      render(<HelpLink topicId={id} />);
      const title = HELP_TOPICS.find((topic) => topic.id === id)?.title;
      expect(title).toBeTruthy();
      expect(screen.getByRole("button", { name: `Help: ${title!}` })).toBeTruthy();
    }
  });
});
