// @vitest-environment jsdom
//
// CommentMarkdown's inline @-mention pills (comment-mentions D7): text runs
// matching a ref in the `mentions` prop are wrapped in a `.dm-mention-pill`
// span via a components override — the sanitizer schema is untouched, so the
// existing comment-markdown.test.tsx security assertions stand unchanged.

import { afterEach, describe, expect, it } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { CommentMarkdown, UNROUTED_MENTION_TITLE } from "../src/ui/comment-markdown";
import type { PrincipalRef } from "@draftmesh/contracts";

afterEach(cleanup);

const mentions: PrincipalRef[] = [
  { name: "Maya", principalId: "01H", principalKind: "user" },
  { name: "Sasha Harper", principalId: "01SG" },
  { name: "Design Team", groupId: "grp-1" },
];

function pills(container: HTMLElement): string[] {
  return [...container.querySelectorAll("[data-dm-mention-pill]")].map((el) => el.textContent ?? "");
}

describe("CommentMarkdown mention pills", () => {
  it("wraps a matching @Name run in a pill span", () => {
    const { container } = render(<CommentMarkdown content="ping @Maya please" mentions={mentions} />);
    expect(pills(container)).toEqual(["@Maya"]);
    const pill = container.querySelector("[data-dm-mention-pill]");
    expect(pill?.className).toBe("dm-mention-pill");
    // The surrounding prose is intact.
    expect(container.textContent).toContain("ping @Maya please");
  });

  it("matches multi-word names longest-first, and group refs too", () => {
    const { container } = render(
      <CommentMarkdown content="cc @Sasha Harper and @Design Team" mentions={mentions} />
    );
    expect(pills(container)).toEqual(["@Sasha Harper", "@Design Team"]);
  });

  it("keeps the author's casing and matches case-insensitively", () => {
    const { container } = render(<CommentMarkdown content="thanks @maya" mentions={mentions} />);
    expect(pills(container)).toEqual(["@maya"]);
  });

  it("requires a word boundary — @Mayan is not a @Maya pill", () => {
    const { container } = render(<CommentMarkdown content="the @Mayan ruins" mentions={mentions} />);
    expect(pills(container)).toEqual([]);
  });

  it("highlights inside emphasis but never inside code or links", () => {
    const { container } = render(
      <CommentMarkdown
        content={"**ask @Maya** but not `@Maya` nor [@Maya](https://example.com)\n\n```\n@Maya\n```"}
        mentions={mentions}
      />
    );
    expect(pills(container)).toEqual(["@Maya"]);
    expect(container.querySelector("strong [data-dm-mention-pill]")).toBeTruthy();
    expect(container.querySelector("code [data-dm-mention-pill]")).toBeNull();
    expect(container.querySelector("a [data-dm-mention-pill]")).toBeNull();
  });

  it("highlights in list items and table cells", () => {
    const { container } = render(
      <CommentMarkdown
        content={"- see @Maya\n\n| who |\n| --- |\n| @Design Team |"}
        mentions={mentions}
      />
    );
    expect(pills(container)).toEqual(["@Maya", "@Design Team"]);
  });

  it("renders unchanged with no mentions prop", () => {
    const { container } = render(<CommentMarkdown content="ping @Maya" />);
    expect(pills(container)).toEqual([]);
    expect(container.textContent).toContain("ping @Maya");
  });

  it("mid-word @ is not a mention start", () => {
    const { container } = render(<CommentMarkdown content="mail maya@Maya.example" mentions={mentions} />);
    expect(pills(container)).toEqual([]);
  });

  // Issue #438: a name-only ref reaches nobody (no email, no Inbox), so its
  // pill must not wear the same "delivered" look as a routed one.
  it("marks a name-only mention as not delivered, and a routed one not", () => {
    const refs: PrincipalRef[] = [
      { name: "Maya", principalId: "01H", principalKind: "user" },
      { name: "Raj Mehta" },
      { name: "Design Team", groupId: "grp-1" },
    ];
    const { container } = render(
      <CommentMarkdown content="@Raj Mehta and @Maya with @Design Team" mentions={refs} />
    );
    expect(pills(container)).toEqual(["@Raj Mehta", "@Maya", "@Design Team"]);
    const unrouted = [...container.querySelectorAll("[data-dm-mention-unrouted]")];
    expect(unrouted.map((el) => el.textContent)).toEqual(["@Raj Mehta"]);
    const raj = unrouted[0]!;
    expect(raj.className).toBe("dm-mention-pill dm-mention-pill-unrouted");
    expect(raj.getAttribute("title")).toBe(UNROUTED_MENTION_TITLE);
    expect(raj.getAttribute("aria-description")).toBe(UNROUTED_MENTION_TITLE);
    expect(UNROUTED_MENTION_TITLE).toMatch(/not delivered/i);
    const routed = [...container.querySelectorAll("[data-dm-mention-pill]:not([data-dm-mention-unrouted])")];
    expect(routed.map((el) => el.className)).toEqual(["dm-mention-pill", "dm-mention-pill"]);
    expect(routed.every((el) => el.getAttribute("title") === null)).toBe(true);
  });

  it("a name carried by both a routed and a name-only ref renders as routed", () => {
    const refs: PrincipalRef[] = [{ name: "Priya" }, { name: "priya", principalId: "user_priya" }];
    const { container } = render(<CommentMarkdown content="ask @Priya" mentions={refs} />);
    expect(pills(container)).toEqual(["@Priya"]);
    expect(container.querySelector("[data-dm-mention-unrouted]")).toBeNull();
  });
});
