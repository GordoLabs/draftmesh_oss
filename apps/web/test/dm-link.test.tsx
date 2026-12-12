// @vitest-environment jsdom
//
// Component tests for DmLink (the react-markdown `a` renderer) + DocLinkContext.
// Covers:
//   - External links render target="_blank" rel="noopener noreferrer"
//   - Internal links with context: plain left-click calls onNavigate + prevents default
//   - Internal links with context: modifier-clicks do NOT call onNavigate
//   - Internal links without context: rendered as a plain anchor (no navigation)
//   - Other (non-.md, fragment-only) links: rendered as plain anchors

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocLinkContext, ProseMarkdown } from "../src/ui/markdown-view";
import type { DocLinkContextValue } from "../src/ui/markdown-view";

afterEach(cleanup);

// ---------------------------------------------------------------------------
// Helper: render ProseMarkdown with optional DocLinkContext
// ---------------------------------------------------------------------------

function renderWithContext(
  markdownContent: string,
  ctx: DocLinkContextValue | null = null
): ReturnType<typeof render> {
  if (ctx === null) {
    return render(<ProseMarkdown content={markdownContent} />);
  }
  return render(
    <DocLinkContext.Provider value={ctx}>
      <ProseMarkdown content={markdownContent} />
    </DocLinkContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// External links
// ---------------------------------------------------------------------------

describe("DmLink — external links", () => {
  it("renders target=_blank for https:// links", () => {
    renderWithContext("[Click](https://example.com)");
    const a = screen.getByRole("link", { name: "Click" });
    expect(a.getAttribute("target")).toBe("_blank");
  });

  it("renders rel containing noopener for https:// links", () => {
    renderWithContext("[Click](https://example.com)");
    const a = screen.getByRole("link", { name: "Click" });
    const rel = a.getAttribute("rel") ?? "";
    expect(rel).toContain("noopener");
  });

  it("renders rel containing noreferrer for https:// links", () => {
    renderWithContext("[Click](https://example.com)");
    const a = screen.getByRole("link", { name: "Click" });
    const rel = a.getAttribute("rel") ?? "";
    expect(rel).toContain("noreferrer");
  });

  it("renders target=_blank even when no DocLinkContext is provided", () => {
    renderWithContext("[Click](https://example.com)", null);
    const a = screen.getByRole("link", { name: "Click" });
    expect(a.getAttribute("target")).toBe("_blank");
  });

  it("renders target=_blank for mailto: links", () => {
    renderWithContext("[Email](mailto:a@b.com)");
    const a = screen.getByRole("link", { name: "Email" });
    expect(a.getAttribute("target")).toBe("_blank");
  });

  it("appends an aria-hidden outbound indicator to external links", () => {
    renderWithContext("[Click](https://example.com)");
    const a = screen.getByRole("link", { name: "Click" });
    const icon = a.querySelector(".dm-external-icon");
    expect(icon).not.toBeNull();
    // Issue #883: prose surfaces draw the arrow as an SVG with NO text node,
    // so the anchor's textContent stays equal to the source text (marker
    // anchoring and selection offsets match against it).
    expect(icon?.querySelector("svg")).not.toBeNull();
    expect(icon?.textContent).toBe("");
    expect(a.textContent).toBe("Click");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    // getByRole({ name: "Click" }) above already succeeded, proving the
    // aria-hidden glyph is excluded from the link's accessible name.
  });
});

// ---------------------------------------------------------------------------
// Internal links WITH context
// ---------------------------------------------------------------------------

describe("DmLink — internal links with context", () => {
  it("calls onNavigate with the resolved path on a plain left-click", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "docs/guide.md",
      onNavigate,
    };
    renderWithContext("[Setup](./setup.md)", ctx);
    const a = screen.getByRole("link", { name: "Setup" });

    fireEvent.click(a, { button: 0 });

    expect(onNavigate).toHaveBeenCalledWith("ws-1", "docs/setup.md", undefined);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("calls onNavigate on a plain click (default button=0)", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "docs/guide.md",
      onNavigate,
    };
    renderWithContext("[Setup](./setup.md)", ctx);
    const a = screen.getByRole("link", { name: "Setup" });

    fireEvent.click(a);

    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("does NOT call onNavigate on a Ctrl+click", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "index.md",
      onNavigate,
    };
    renderWithContext("[Doc](other.md)", ctx);
    const a = screen.getByRole("link", { name: "Doc" });

    fireEvent.click(a, { button: 0, ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("does NOT call onNavigate on a Meta+click", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "index.md",
      onNavigate,
    };
    renderWithContext("[Doc](other.md)", ctx);
    const a = screen.getByRole("link", { name: "Doc" });

    fireEvent.click(a, { button: 0, metaKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("does NOT call onNavigate on a Shift+click", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "index.md",
      onNavigate,
    };
    renderWithContext("[Doc](other.md)", ctx);
    const a = screen.getByRole("link", { name: "Doc" });

    fireEvent.click(a, { button: 0, shiftKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("does NOT call onNavigate on a middle-click (button=1)", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "index.md",
      onNavigate,
    };
    renderWithContext("[Doc](other.md)", ctx);
    const a = screen.getByRole("link", { name: "Doc" });

    // fireEvent.click defaults to button=0; we pass button=1 for middle-click
    fireEvent.click(a, { button: 1 });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("resolves ../ paths correctly through context", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "a/b/c.md",
      onNavigate,
    };
    renderWithContext("[Up](../../x.md)", ctx);
    const a = screen.getByRole("link", { name: "Up" });

    fireEvent.click(a, { button: 0 });
    expect(onNavigate).toHaveBeenCalledWith("ws-1", "x.md", undefined);
  });

  it("passes fragment as 3rd arg when the link has a #fragment", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "index.md",
      onNavigate,
    };
    renderWithContext("[Other](other.md#sec)", ctx);
    const a = screen.getByRole("link", { name: "Other" });

    fireEvent.click(a, { button: 0 });
    expect(onNavigate).toHaveBeenCalledWith("ws-1", "other.md", "sec");
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("passes undefined fragment when the link has no #fragment", () => {
    const onNavigate = vi.fn();
    const ctx: DocLinkContextValue = {
      ws: "ws-1",
      currentPath: "index.md",
      onNavigate,
    };
    renderWithContext("[Doc](other.md)", ctx);
    const a = screen.getByRole("link", { name: "Doc" });

    fireEvent.click(a, { button: 0 });
    expect(onNavigate).toHaveBeenCalledWith("ws-1", "other.md", undefined);
  });
});

// ---------------------------------------------------------------------------
// Internal links WITHOUT context
// ---------------------------------------------------------------------------

describe("DmLink — internal links without context", () => {
  it("renders a plain anchor (no target=_blank) for internal link without context", () => {
    renderWithContext("[Setup](./setup.md)", null);
    const a = screen.getByRole("link", { name: "Setup" });
    expect(a.getAttribute("target")).toBeNull();
  });

  it("preserves the href attribute for internal link without context", () => {
    renderWithContext("[Setup](./setup.md)", null);
    const a = screen.getByRole("link", { name: "Setup" });
    expect(a.getAttribute("href")).toBe("./setup.md");
  });
});

// ---------------------------------------------------------------------------
// Other links (non-.md, fragment-only)
// ---------------------------------------------------------------------------

describe("DmLink — other links", () => {
  it("renders a pure #fragment as a plain anchor (no target)", () => {
    renderWithContext("[Section](#intro)");
    const a = screen.getByRole("link", { name: "Section" });
    expect(a.getAttribute("target")).toBeNull();
    expect(a.getAttribute("href")).toBe("#intro");
  });

  it("renders a non-.md relative path as a plain anchor (no target)", () => {
    renderWithContext("[Image](./logo.png)");
    const a = screen.getByRole("link", { name: "Image" });
    expect(a.getAttribute("target")).toBeNull();
  });
});
