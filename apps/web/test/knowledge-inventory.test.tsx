// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { KnowledgeInventory } from "../src/ui/knowledge-inventory";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const NOW = Date.parse("2026-10-04T00:00:00Z");
const DOCS: DocListItem[] = [
  { path: "revenue.md", title: "Revenue", knowledge: { type: "metric", status: "stable", staleAfter: "2026-10-05T00:00:00Z", verification: { count: 1, humanClaim: true } } },
  { path: "legacy.md", knowledge: { type: "metric", status: "deprecated", staleAfter: "2026-10-04T00:00:00Z" } },
  { path: "draft.md", knowledge: { type: "dimension", status: "draft" } },
  { path: "notes.md" },
];

function view(workspaceKey = "ws-a") {
  const onOpen = vi.fn();
  const result = render(
    <KnowledgeInventory
      workspaceKey={workspaceKey}
      hint={{ evidence: "inferred" }}
      docs={DOCS}
      now={NOW}
      titleFor={(path) => DOCS.find((doc) => doc.path === path)?.title ?? path}
      onOpen={onOpen}
    />
  );
  return { onOpen, ...result };
}

describe("KnowledgeInventory", () => {
  it("renders neutral source claims, groups, and opens the source document", () => {
    const { onOpen } = view();
    expect(screen.getByText("Knowledge metadata detected")).toBeTruthy();
    expect(screen.getByText("Other documents")).toBeTruthy();
    expect(document.body.textContent).toContain("From file · Human review claimed in file");
    expect(document.body.textContent).toContain("DraftMesh sign-offs are shown separately");
    expect(document.body.textContent).not.toContain("Approved");
    fireEvent.click(screen.getByRole("button", { name: /Revenue/ }));
    expect(onOpen).toHaveBeenCalledWith("revenue.md");
  });

  it("filters only explicit statuses and hides a document at its exact deadline", () => {
    view();
    fireEvent.click(screen.getByRole("button", { name: "Stable" }));
    expect(document.body.textContent).toContain("revenue.md");
    expect(document.body.textContent).not.toContain("notes.md");
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide expired" }));
    expect(document.body.textContent).not.toContain("legacy.md");
  });

  it("resets filters when the workspace changes", () => {
    const rendered = view();
    fireEvent.click(screen.getByRole("button", { name: "Draft" }));
    expect(document.body.textContent).not.toContain("revenue.md");
    rendered.rerender(
      <KnowledgeInventory workspaceKey="ws-b" hint={{ evidence: "inferred" }} docs={DOCS} now={NOW} titleFor={(path) => path} onOpen={vi.fn()} />
    );
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("advances at the nearest expiry without new props or a map resweep", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const deadline = new Date(NOW + 1_000).toISOString();
    render(
      <KnowledgeInventory
        workspaceKey="ws-live"
        hint={{ evidence: "inferred" }}
        docs={[{ path: "soon.md", knowledge: { type: "metric", status: "stable", staleAfter: deadline } }]}
        titleFor={(path) => path}
        onOpen={vi.fn()}
      />
    );
    expect(document.body.textContent).toContain(`Expires: ${deadline}`);
    act(() => vi.advanceTimersByTime(1_000));
    expect(document.body.textContent).toContain(`Expired: ${deadline}`);
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide expired" }));
    expect(document.body.textContent).toContain("No matching loaded documents");
  });

  it("uses the current time when refreshed metadata arrives after its deadline", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const props = { workspaceKey: "ws-refresh", hint: { evidence: "inferred" as const }, titleFor: (path: string) => path, onOpen: vi.fn() };
    const rendered = render(<KnowledgeInventory {...props} docs={[{ path: "late.md" }]} />);
    vi.setSystemTime(NOW + 2_000);
    const deadline = new Date(NOW + 1_000).toISOString();
    rendered.rerender(<KnowledgeInventory {...props} docs={[{ path: "late.md", knowledge: { type: "Metric", staleAfter: deadline } }]} />);
    expect(document.body.textContent).toContain(`Expired: ${deadline}`);
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide expired" }));
    expect(document.body.textContent).toContain("No matching loaded documents");
  });
});
