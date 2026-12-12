// @vitest-environment jsdom
//
// Issue #883 — autodetected references on the React render surfaces
// (ProseMarkdown / FragmentMarkdown): document references resolve through
// DocRefContext and render through DmLink; GitHub references are external
// links; a same-origin deep link navigates in-app (spec AC 1–5, 9).

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DocLinkContext,
  DocRefContext,
  FragmentMarkdown,
  ProseMarkdown,
  type DocLinkContextValue,
} from "../src/ui/markdown-view";
import { createDocRefResolver } from "../src/workspaces/doc-ref-resolver";

afterEach(cleanup);

const WS = "01WSAUTOLINKMD000000000AA";
const CURRENT = "product/plan.md";
const LISTED = ["product/overview.md", "specs/x.md", "README.md"];

function renderProse(
  content: string,
  opts: { listed?: string[] | null; nav?: DocLinkContextValue | null } = {}
): ReturnType<typeof render> {
  const listed = opts.listed === undefined ? LISTED : opts.listed;
  const resolver =
    listed === null ? null : createDocRefResolver({ docs: listed.map((path) => ({ path })), complete: true });
  const nav = opts.nav ?? null;
  return render(
    <DocLinkContext.Provider value={nav}>
      <DocRefContext.Provider value={{ resolver, fromDocPath: CURRENT }}>
        <ProseMarkdown content={content} />
      </DocRefContext.Provider>
    </DocLinkContext.Provider>
  );
}

function navCtx(onNavigate = vi.fn()): DocLinkContextValue {
  return { ws: WS, currentPath: CURRENT, onNavigate };
}

describe("ProseMarkdown — document references", () => {
  it("renders a resolved reference as an internal DmLink that navigates in-app", () => {
    const onNavigate = vi.fn();
    const { container } = renderProse("See ../specs/x.md#goals for detail.", { nav: navCtx(onNavigate) });
    const a = container.querySelector("a[data-dm-autolink='doc']") as HTMLAnchorElement;
    expect(a).not.toBeNull();
    expect(a.getAttribute("href")).toBe("/specs/x.md#goals");
    expect(a.textContent).toBe("../specs/x.md#goals");
    expect(a.hasAttribute("target")).toBe(false);
    expect(a.getAttribute("data-sourcepos")).toMatch(/:4-\d+:\d+:23$/);
    fireEvent.click(a);
    expect(onNavigate).toHaveBeenCalledWith(WS, "specs/x.md", "goals");
  });

  it("resolves a bare basename through the unique-basename rung", () => {
    const { container } = renderProse("Read overview.md first.");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/product/overview.md");
  });

  it("renders an unresolved reference as plain text — no span, no attributes", () => {
    const { container } = renderProse("See missing.md now.");
    const p = container.querySelector("p")!;
    expect(p.querySelector("a, span")).toBeNull();
    expect(p.textContent).toBe("See missing.md now.");
    expect(container.querySelector("[data-dm-docref]")).toBeNull();
  });

  it("renders every reference as plain text with no resolver", () => {
    const { container } = renderProse("See README.md now.", { listed: null });
    expect(container.querySelector("a, [data-dm-docref]")).toBeNull();
    expect(container.textContent).toContain("See README.md now.");
  });

  it("leaves references in inline code and in explicit links alone", () => {
    const { container } = renderProse("Run `README.md` or see [the plan](notes.md).");
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("notes.md");
    expect(container.querySelector("code")?.textContent).toBe("README.md");
  });
});

describe("ProseMarkdown — GitHub references", () => {
  it("renders owner/repo#N as an external link to github.com, new tab, noopener, with a textless ↗", () => {
    const { container } = renderProse("Fixed by ExampleCo/draftmesh_example#312.");
    const a = container.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("https://github.com/ExampleCo/draftmesh_example/issues/312");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.getAttribute("data-dm-autolink")).toBe("github");
    const icon = a.querySelector(".dm-external-icon");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.querySelector("svg")).not.toBeNull();
  });

  // AC 14: the anchor's text must be exactly the source text, or a comment
  // anchored across it misses its exact match in the mobile reader.
  it("keeps the anchor's text equal to its source text (autolinked and explicit, prose and fragment)", () => {
    const md = "Fixed by ExampleCo/draftmesh_example#312 and [the docs](https://example.com/docs).";
    for (const Surface of [ProseMarkdown, FragmentMarkdown]) {
      const { container } = render(
        <DocRefContext.Provider value={{ resolver: null, fromDocPath: CURRENT }}>
          <Surface content={md} />
        </DocRefContext.Provider>
      );
      const texts = Array.from(container.querySelectorAll("a")).map((a) => a.textContent);
      expect(texts).toEqual(["ExampleCo/draftmesh_example#312", "the docs"]);
      expect(container.textContent).not.toContain("↗");
      cleanup();
    }
  });

  it("links bare #N only with a frontmatter repository", () => {
    const without = renderProse("See #12.");
    expect(without.container.querySelector("a")).toBeNull();
    cleanup();
    const { container } = renderProse("---\nrepository: o/r\n---\n\nSee #12.");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://github.com/o/r/issues/12");
  });

  it("links bare #N when the document's explicit github links name one repo", () => {
    const { container } = renderProse("See [PR](https://github.com/o/r/pull/3) and #12.");
    const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["https://github.com/o/r/pull/3", "https://github.com/o/r/issues/12"]);
  });

  it("never links bare #N when two repos are linked, and never a hex colour", () => {
    const { container } = renderProse(
      "[a](https://github.com/o/r/pull/3) [b](https://github.com/o/other/pull/4) #12 #ff8800"
    );
    expect(container.querySelectorAll("a")).toHaveLength(2);
    cleanup();
    const fm = renderProse("---\nrepository: o/r\n---\n\nColour #ff8800.");
    expect(fm.container.querySelector("a")).toBeNull();
  });
});

describe("DmLink — same-origin deep links (G5)", () => {
  it("navigates a same-origin deep link into the open workspace in-app", () => {
    const onNavigate = vi.fn();
    const href = `${window.location.origin}/?openWs=${WS}&doc=specs%2Fx.md#scope`;
    const { container } = renderProse(`[spec](${href})`, { nav: navCtx(onNavigate) });
    const a = container.querySelector("a")!;
    expect(a.hasAttribute("target")).toBe(false);
    fireEvent.click(a);
    expect(onNavigate).toHaveBeenCalledWith(WS, "specs/x.md", "scope");
  });

  it("keeps the new-tab treatment for another workspace's deep link", () => {
    const onNavigate = vi.fn();
    const href = `${window.location.origin}/?openWs=OTHERWS&doc=a.md`;
    const { container } = renderProse(`[spec](${href})`, { nav: navCtx(onNavigate) });
    const a = container.querySelector("a")!;
    expect(a.getAttribute("target")).toBe("_blank");
    fireEvent.click(a);
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe("FragmentMarkdown — references in a suggestion payload", () => {
  it("resolves document references and links GitHub references", () => {
    const resolver = createDocRefResolver({ docs: LISTED.map((path) => ({ path })), complete: true });
    const { container } = render(
      <DocRefContext.Provider value={{ resolver, fromDocPath: CURRENT }}>
        <FragmentMarkdown content="Move to README.md, per o/r#9." />
      </DocRefContext.Provider>
    );
    const hrefs = Array.from(container.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/README.md", "https://github.com/o/r/issues/9"]);
  });
});
