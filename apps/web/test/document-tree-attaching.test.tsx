// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentTree } from "../src/ui/document-tree";
import type { DocTreeStore } from "../src/workspaces/doc-tree-store";
import { wsSummary } from "./helpers";

afterEach(cleanup);

describe("DocumentTree attaching workspace", () => {
  it("shows the row but refuses pointer and keyboard expansion", () => {
    const ensureWorkspace = vi.fn(() => {
      throw new Error("an attaching workspace must not open a docs store");
    });
    const treeStore: DocTreeStore = {
      ensureWorkspace,
      getWorkspace: () => undefined,
      subscribe: () => () => undefined,
    };
    const onToggle = vi.fn();

    render(
      <DocumentTree
        workspaces={[
          wsSummary({
            ws: "01WSATTACHINGAAAAAAAAAAAAA",
            path: "/Users/maya/starting",
            availability: "attaching",
          }),
        ]}
        treeStore={treeStore}
        expanded={new Set(["01WSATTACHINGAAAAAAAAAAAAA"])}
        selectedDoc={null}
        onToggle={onToggle}
        onOpenDoc={() => undefined}
      />
    );

    const row = screen.getByRole("treeitem");
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.textContent).toContain("Attaching…");
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: "ArrowRight" });
    fireEvent.keyDown(row, { key: "Enter" });
    expect(ensureWorkspace).not.toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
  });
});
