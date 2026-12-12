// @vitest-environment jsdom
//
// Issue #771: one section-label style, sentence case, defined once.
//
// jsdom never loads the stylesheet, so this file proves the claim in two
// halves: the CSS source (the shared rule is sentence case on the #776 muted
// token, and no legacy label rule still upper-cases or tracks), and the rendered
// markup (the desktop landing's recents heading carries the shared class with
// its sentence-case text exactly as written).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import type { DocActivity } from "../src/workspaces/doc-activity";
import { RecentDocsSection } from "../src/ui/recent-docs-section";
import { recentsHeading } from "../src/inbox/docs-listing";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), "utf8");
const styles = read("../src/styles.css");

/** The declaration block of the first rule whose selector is exactly `selector`. */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (match?.[1] === undefined) throw new Error(`Missing rule ${selector}`);
  return match[1];
}

afterEach(cleanup);

describe("issue #771 shared section-label rule", () => {
  it("is sentence case, untracked, 12px semibold on the #776 muted token", () => {
    const body = ruleBody(styles, ".dm-section-label");
    expect(body).toMatch(/text-transform:\s*none/);
    expect(body).toMatch(/letter-spacing:\s*normal/);
    expect(body).toMatch(/font-size:\s*12px/);
    expect(body).toMatch(/font-weight:\s*600/);
    expect(body).toMatch(/color:\s*var\(--dm-muted\)/);
    // Typography only — spacing stays with the call site's utilities.
    expect(body).not.toMatch(/\b(margin|padding)\s*:/);
  });

  it("sits in a layer so call-site utilities (spacing, deliberate tone) still win", () => {
    expect(styles).toMatch(/@layer components\s*\{\s*\.dm-section-label\s*\{/);
  });

  it.each([
    [styles, ".dm-guest-comments-title"],
  ])("%#: %s keeps only layout — no caps, tracking or its own type", (css, selector) => {
    const body = ruleBody(css, selector);
    expect(body).not.toMatch(/text-transform|letter-spacing|font-size|font-weight|(^|[;\s])color\s*:/);
  });
});

describe("issue #771 section labels in the markup", () => {
  it("desktop: the landing's recents heading carries the shared class, in sentence case", () => {
    const docs: DocListItem[] = [{ path: "plans/launch.md", modifiedAt: "2026-08-14T10:00:00.000Z" }];
    render(
      <RecentDocsSection
        docs={docs}
        waitingPaths={[]}
        activity={new Map<string, DocActivity>()}
        now={Date.parse("2026-08-15T10:00:00.000Z")}
        onOpen={vi.fn()}
      />
    );
    const heading = screen.getByRole("heading", { name: "Recently edited" });
    expect(heading.classList.contains("dm-section-label")).toBe(true);
    expect(heading.className).not.toMatch(/\buppercase\b|\btracking-/);
    expect(heading.textContent).toBe("Recently edited");
  });

  it("desktop: the waiting-basis heading carries the shared class, in sentence case", () => {
    const docs: DocListItem[] = [{ path: "plans/launch.md" }, { path: "README.md" }];
    render(
      <RecentDocsSection
        docs={docs}
        waitingPaths={["plans/launch.md"]}
        activity={
          new Map<string, DocActivity>([
            ["plans/launch.md", { open: 1, needsMe: 1, signoffRequested: false, latest: null }],
          ])
        }
        now={Date.parse("2026-08-15T10:00:00.000Z")}
        onOpen={vi.fn()}
      />
    );
    const name = recentsHeading("waiting", true);
    const heading = screen.getByRole("heading", { name });
    expect(heading.classList.contains("dm-section-label")).toBe(true);
    expect(heading.textContent).toBe("Waiting on you, then A–Z");
  });
});
