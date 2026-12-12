// @vitest-environment jsdom
//
// The document header — epic #406 Phase 0+1: ONE constant 48px row.
//
// jsdom performs no real layout or sticky physics, so these tests assert on
// class tokens, attributes and DOM-subtree relationships — never on real
// sticky positioning, which has to be confirmed in a browser.
//
// What this file guards, and why each line is here:
//
//   1. STRUCTURE — [data-dm-doc-bar] is sticky, top-0, opaque, above the prose
//      overlays, and is ONE row: `h-12`, a single flex line, no wrapping. The
//      prose area is not inside it. The old two-row shape (a role="toolbar"
//      action row plus a mode row underneath) is gone, and so is the
//      role="toolbar" itself.
//   2. THE THREE ZONES — identity (crumb + first-heading title + the quiet save
//      status), the centred mode control, and the right cluster (sign-off,
//      "More actions", the open count, History, Agents).
//   3. WHAT LEFT — Form reply, Export, Share and the open-questions pill are
//      not in the row at all. Form reply and Export are overflow rows, Share
//      is cut, and the questions pill folded into the one count.
//   4. THE OVERFLOW — its rows are gated, and it closes on a mode change.
//
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { openWorkspacePicker } from "./shell-test-utils";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

// ---------------------------------------------------------------------------
// Fixed workspace + document
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSBAR000000000000000BB", path: "/Users/sticky/bar-test" });
const DOC_PATH = "sticky-doc.md";

// Tall multi-paragraph document — simulates a real doc with visible content.
const DOC_CONTENT = [
  "# Sticky Bar Test Document",
  "",
  "First paragraph with enough content to make the page scrollable.",
  "",
  "Second paragraph continues the prose.",
  "",
  "Third paragraph adds more body content.",
  "",
  "Fourth paragraph keeps going with additional material.",
  "",
  "Fifth paragraph is still here with content.",
  "",
  "Sixth paragraph approaches the middle of the document.",
  "",
  "Seventh paragraph continues past the fold.",
  "",
  "Eighth paragraph adds depth to the content.",
  "",
  "Ninth paragraph near the bottom of the document.",
  "",
  "Tenth paragraph at the end of our test fixture.",
].join("\n");

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-18T10:00:00.000Z" };
}

// ---------------------------------------------------------------------------
// Build a connection store over a routed fetch
// ---------------------------------------------------------------------------

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

// ---------------------------------------------------------------------------
// Standard method-aware route factory
// ---------------------------------------------------------------------------

function baseRoutes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function docRoutes(): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V0" })
    ),
    ...baseRoutes(),
  ];
}

// ---------------------------------------------------------------------------
// Render helpers (modelled verbatim on layout-scroll-isolation.test.tsx)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
    if (!option) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

async function openDocument(path: string): Promise<void> {
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Shared settle helper: render + navigate to an open document.
// ---------------------------------------------------------------------------

async function openNormalDoc(): Promise<void> {
  const store = storeWith(
    mswFetch(...docRoutes()) as unknown as typeof fetch
  );
  await renderAndSettle(store);
  await pickWorkspace();
  await openDocument(DOC_PATH);
  // Wait until the document content is present in the DOM.
  await waitFor(() => {
    expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
  });
}

// ---------------------------------------------------------------------------
// 1. Structure — one sticky, opaque, single-height row
// ---------------------------------------------------------------------------

function bar(): HTMLElement {
  const el = document.querySelector("[data-dm-doc-bar]");
  if (el === null) throw new Error("no [data-dm-doc-bar]");
  return el as HTMLElement;
}

function openOverflow(): void {
  fireEvent.click(within(bar()).getByRole("button", { name: "More actions" }));
}

describe("the document header is one constant row", () => {
  it("[data-dm-doc-bar] exists, is sticky at the top, opaque and above the prose overlays", async () => {
    await openNormalDoc();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // `bg-white` covers prose scrolling beneath it; `z-30` clears the prose
    // overlay layers (BlockHoverAffordance is z-20). Epic #406 moved the fill
    // from the canvas token to white: the row is a surface of its own now, not
    // a padded band of the canvas.
    expect(bar().className).toContain("sticky");
    expect(bar().className).toContain("top-0");
    expect(bar().className).toContain("bg-white");
    expect(bar().className).toContain("z-30");
  });

  it("is a single 48px flex row that cannot wrap", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // The whole contract of the phase in three tokens: a fixed height, one
    // flex line, and no `flex-wrap`. A control that will not fit displaces
    // another; it never pushes the prose down by half a line.
    expect(bar().className).toContain("h-12");
    expect(bar().className).toContain("flex");
    expect(bar().className).not.toContain("flex-wrap");
    expect(bar().className).not.toContain("flex-col");
  });

  it("has no role=toolbar action row and no second row under the mode control", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // The mode control used to live in a row of its own BENEATH a
    // role="toolbar". There is no toolbar and no second row now — the mode
    // control is the row's centre.
    expect(within(bar()).queryByRole("toolbar", { name: "Editor actions" })).toBeNull();
    expect(bar().querySelector("[data-dm-mode-indicator]")).not.toBeNull();
  });

  it("carries no formatting chrome in the reading mode", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    expect(bar().querySelector("[data-dm-format-row]")).toBeNull();
    expect(within(bar()).queryByRole("button", { name: /Bold/i })).toBeNull();
  });

  it("[data-doc-prose-area] is NOT a descendant of the bar, and the scroller has no transparent top band", async () => {
    await openNormalDoc();

    await waitFor(() => {
      expect(document.querySelector("[data-doc-prose-area]")).not.toBeNull();
    });

    const proseArea = document.querySelector("[data-doc-prose-area]") as HTMLElement;
    expect(bar().contains(proseArea)).toBe(false);
    // `isolate` keeps the prose overlay layers contained beneath the bar.
    expect(proseArea.className).toContain("isolate");
    // A transparent top padding on the scroller let content show ABOVE the
    // bar; the bar's own opaque fill is what holds that edge now.
    const scroller = document.querySelector("[data-dm-doc-scroll]") as HTMLElement;
    expect(scroller.className).not.toContain("py-6");
  });
});

// ---------------------------------------------------------------------------
// 2. The three zones
// ---------------------------------------------------------------------------

describe("the row's three zones", () => {
  it("identity: the folder crumb, the first-heading title, and the save status as quiet text", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-title]")).not.toBeNull();
    });

    const identity = document.querySelector("[data-dm-doc-title]") as HTMLElement;
    expect(bar().contains(identity)).toBe(true);
    // The document's own first heading, not the filename it happens to sit in.
    expect(identity.textContent ?? "").toContain("Sticky Bar Test Document");
    // The save status rides the crumb line rather than standing as its own
    // control: there is at least one role=status inside the row.
    expect(within(bar()).queryAllByRole("status").length).toBeGreaterThan(0);
  });

  it("centre: the mode control, reporting the current mode", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    expect(within(bar()).getByRole("group", { name: "Document mode" })).toBeTruthy();
    expect(within(bar()).getByRole("button", { name: "Read" })).toBeTruthy();
    expect(
      bar().querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")
    ).toBe("view");
  });

  it("right: More actions and the ONE rail control — History and Agents are gone", async () => {
    // #406 Phase 2: the row's right zone used to carry three right-rail
    // controls (count, History, Agents) for what is one rail. It carries one.
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    expect(within(bar()).getByRole("button", { name: "More actions" })).toBeTruthy();
    // The count is OPEN threads plus open sign-off asks — not every marker the
    // panel lists. This fixture has none of either.
    const count = within(bar()).getByRole("button", { name: "Comments, 0 open" });
    expect(count.getAttribute("aria-pressed")).toBe("false");
    expect(count.getAttribute("aria-controls")).toBe("inspector");
    expect(within(bar()).queryByRole("button", { name: "Version history" })).toBeNull();
    expect(within(bar()).queryByRole("button", { name: "Expand Agents" })).toBeNull();
  });

  it("clicking the rail control flips its aria-expanded and draws the tab row", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    const railBtn = within(bar()).getByRole("button", { name: "Comments, 0 open" });
    expect(railBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(railBtn);
    await waitFor(() => {
      expect(railBtn.getAttribute("aria-expanded")).toBe("true");
    });
    expect(screen.getByRole("tablist", { name: "Inspector" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "History" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// 3. What left the row — and where each one went
// ---------------------------------------------------------------------------

describe("the demoted verbs are out of the row", () => {
  it("Form reply, Export, Share and the open-questions pill are not in the header", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    expect(within(bar()).queryByRole("button", { name: /Form reply/i })).toBeNull();
    expect(bar().querySelector("[data-dm-export-button]")).toBeNull();
    expect(bar().querySelector("[data-dm-share-button]")).toBeNull();
    expect(bar().querySelector("[data-dm-open-questions-badge]")).toBeNull();
  });

  it("Export and the source view land in the overflow; Share is gone", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    openOverflow();
    const menu = screen.getByRole("menu", { name: "Document actions" });
    expect(within(menu).getByRole("menuitem", { name: "Export to Word…" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Export to PDF…" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "View markdown source" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Copy link" })).toBeTruthy();
    // Sharing is cut: no Share… row and no request-access row.
    expect(within(menu).queryByRole("menuitem", { name: "Share…" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /request/i })).toBeNull();
  });

  it("the agent handoff row is hidden while there is no open thread", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    openOverflow();
    // Gated on an open thread to hand off. This fixture has none, so the row
    // is absent — not a disabled row explaining why.
    expect(
      screen.queryByRole("menuitem", { name: "Copy agent handoff prompt" })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. The overflow's own behaviour
// ---------------------------------------------------------------------------

describe("the overflow menu", () => {
  it("opens, reports it on the trigger, and closes on Escape", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    const trigger = within(bar()).getByRole("button", { name: "More actions" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Document actions" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "Document actions" })).toBeNull();
    });
  });

  it("closes when the mode changes — a menu left standing over a surface it no longer describes", async () => {
    await openNormalDoc();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    openOverflow();
    fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));

    await waitFor(() => {
      expect(
        bar().querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")
      ).toBe("code");
    });
    expect(screen.queryByRole("menu", { name: "Document actions" })).toBeNull();

    // And the Source segment is now there to get back out by.
    expect(
      within(bar()).getByRole("button", { name: "Source" }).getAttribute("aria-pressed")
    ).toBe("true");
  });
});
