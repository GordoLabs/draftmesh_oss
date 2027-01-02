// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { useState, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilesExplorer, type FilesExplorerProps } from "../src/ui/files-explorer";
import { createDocsStore } from "../src/workspaces/docs-store";
import { mswFetch } from "./msw-fetch";

const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DOCS = [
  { path: "Zoo.md" },
  { path: "README.md", title: "Handbook" },
  { path: "specs/10-failover.md", title: "ADR 10: Failover" },
  { path: "specs/2-log.md", title: "ADR 2: Event log" },
  { path: "specs/deep/pricing.md", title: "Pricing tiers" },
];

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

async function mount(over: Partial<FilesExplorerProps> = {}, ready = /Handbook/): Promise<{ onOpenDoc: ReturnType<typeof vi.fn> }> {
  const fetchFn = mswFetch(http.get("*/v1/workspaces/:ws/docs", () => HttpResponse.json({ docs: DOCS, nextCursor: null })));
  const store = createDocsStore({
    request: (path, init) => fetchFn(`http://docs.example.com${path}`, init),
  });
  const onOpenDoc = vi.fn();
  function Harness(): JSX.Element {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
    return (
      <FilesExplorer
        ws={WS}
        store={store}
        expanded={expanded}
        selectedDoc={null}
        onToggle={(key) =>
          setExpanded((prev) => new Set(prev.has(key) ? [...prev].filter((k) => k !== key) : [...prev, key]))
        }
        onOpenDoc={onOpenDoc}
        onCollapseAll={() => setExpanded(new Set())}
        onSearchText={() => {}}
        waiting={new Map()}
        scrollRef={null}
        {...over}
      />
    );
  }
  render(<Harness />);
  await store.open(WS);
  await screen.findByRole("treeitem", { name: ready });
  return { onOpenDoc };
}

const rows = (): string[] => screen.getAllByRole("treeitem").map((row) => row.textContent ?? "");
const filter = (): HTMLElement => screen.getByRole("textbox", { name: "Filter files" });

describe("FilesExplorer", () => {
  it("shows titles, folders first and README at the top of its folder's documents", async () => {
    await mount();
    expect(rows()).toEqual(["specs", "Handbook", "Zoo.md"]);
    fireEvent.click(screen.getByRole("treeitem", { name: /specs/ }));
    // Numbers count as numbers: 2 before 10.
    expect(rows()).toEqual(["specs", "deep", "ADR 2: Event log", "ADR 10: Failover", "Handbook", "Zoo.md"]);
    fireEvent.click(screen.getByRole("button", { name: "Collapse all folders" }));
    expect(rows()).toEqual(["specs", "Handbook", "Zoo.md"]);
  });

  it("switches to file names and remembers it", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "File names" }));
    expect(rows()).toEqual(["specs", "README.md", "Zoo.md"]);
    cleanup();
    await mount({}, /README/);
    expect(rows()).toEqual(["specs", "README.md", "Zoo.md"]);
  });

  it("filters by title or file name, opens the folders on the way, and opens the first match on Enter", async () => {
    const { onOpenDoc } = await mount();
    fireEvent.change(filter(), { target: { value: "pricing" } });
    expect(rows()).toEqual(["specs", "deep", "Pricing tiers"]);
    expect(screen.getByText("Pricing", { selector: "mark" })).toBeTruthy();
    fireEvent.keyDown(filter(), { key: "Enter" });
    expect(onOpenDoc).toHaveBeenCalledWith(WS, "specs/deep/pricing.md");
    fireEvent.keyDown(filter(), { key: "Escape" });
    expect(rows()).toEqual(["specs", "Handbook", "Zoo.md"]);
  });

  it("goes from the filter into the list with the Down key", async () => {
    await mount();
    filter().focus();
    fireEvent.keyDown(filter(), { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("role")).toBe("treeitem");
  });

  it("offers to search inside documents when no name matches", async () => {
    const onSearchText = vi.fn();
    await mount({ onSearchText });
    fireEvent.change(filter(), { target: { value: " refund " } });
    fireEvent.click(screen.getByRole("button", { name: /Search inside documents/ }));
    expect(onSearchText).toHaveBeenCalledWith("refund");
  });

  it("pins and unpins a document", async () => {
    const { onOpenDoc } = await mount();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /Handbook/ }));
    fireEvent.click(screen.getByText("Pin to top"));
    const pinned = await waitFor(() => screen.getByRole("region", { name: "Pinned" }));
    fireEvent.click(within(pinned).getByText("Handbook"));
    expect(onOpenDoc).toHaveBeenCalledWith(WS, "README.md");
    fireEvent.click(within(pinned).getByRole("button", { name: "Unpin Handbook" }));
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
  });

  it("moves a dropped document into the folder", async () => {
    const onMoveDoc = vi.fn();
    await mount({ onMoveDoc });
    const dataTransfer = { setData: () => {}, getData: () => "", effectAllowed: "", dropEffect: "", types: [] };
    fireEvent.dragStart(screen.getByRole("treeitem", { name: /Zoo/ }), { dataTransfer });
    fireEvent.dragOver(screen.getByRole("treeitem", { name: /specs/ }), { dataTransfer });
    fireEvent.drop(screen.getByRole("treeitem", { name: /specs/ }), { dataTransfer });
    expect(onMoveDoc).toHaveBeenCalledWith(WS, "Zoo.md", "specs");
  });

  it("offers no create, move or deleted-files control to a caller who may not", async () => {
    await mount();
    expect(screen.queryByTestId("files-new-document")).toBeNull();
    expect(screen.queryByTestId("files-deleted-files")).toBeNull();
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: /Handbook/ }));
    expect(screen.queryByText("Move to…")).toBeNull();
  });
});
