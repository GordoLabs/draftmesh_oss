// Issue #1582: a refused (stale) save now names who made the change, and the
// assistant and command-line doors also name the version the document is on.
// The Help pages that describe a refused save say so (the compliance rule in
// AGENTS.md: the page changes in the same change as the behaviour).

import { describe, expect, it } from "vitest";
import { HELP_TOPICS } from "../src/help";

const CLAIM =
  "A refused save names who made the change and, for an assistant or the command line, the version the document is now on.";

describe("Help: a refused save names the mover (#1582)", () => {
  it.each(["history-and-search", "reading-editing-suggesting"])("%s carries the claim once", (id) => {
    const topic = HELP_TOPICS.find((candidate) => candidate.id === id);
    if (topic === undefined) throw new Error(`no help topic ${id}`);
    expect(topic.content.split(CLAIM)).toHaveLength(2);
  });
});
