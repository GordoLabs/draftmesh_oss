// @vitest-environment jsdom
//
// JsonTreeView — the read-only pretty view for JSON data docs.
//
// No jest-dom matchers are installed in this repo (see approval-controls.test.tsx),
// so existence is asserted with getByText/queryByText + toBeTruthy()/toBeNull().
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { JsonTreeView } from "../src/ui/json-tree-view";

afterEach(() => {
  cleanup();
});

describe("JsonTreeView", () => {
  it("renders keys and primitive values of an object", () => {
    render(<JsonTreeView content='{"name": "Ada", "count": 2, "ok": true, "none": null}' />);
    expect(screen.getByText("name")).toBeTruthy();
    expect(screen.getByText('"Ada"')).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("true")).toBeTruthy();
    expect(screen.getByText("null")).toBeTruthy();
  });

  it("collapses and expands nested containers", () => {
    render(<JsonTreeView content='{"rows": [{"id": 1}]}' />);
    // containers render expanded; clicking the "rows" toggle hides "id"
    expect(screen.getByText("id")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /rows/ }));
    expect(screen.queryByText("id")).toBeNull();
    // …and clicking again brings it back.
    fireEvent.click(screen.getByRole("button", { name: /rows/ }));
    expect(screen.getByText("id")).toBeTruthy();
  });

  it("renders array indices", () => {
    render(<JsonTreeView content='["a", "b"]' />);
    expect(screen.getByText("0")).toBeTruthy();
    expect(screen.getByText("1")).toBeTruthy();
  });

  it("falls back to a notice + raw content for invalid JSON", () => {
    render(<JsonTreeView content="{broken" />);
    expect(screen.getByRole("status").textContent ?? "").toMatch(/^Invalid JSON/);
    expect(screen.getByText("{broken")).toBeTruthy();
  });

  // The recovery hint is the one part of that notice that is surface-specific,
  // and the DEFAULT is what a new call site inherits by omission — so it has to
  // be the line that is true everywhere. The phone surface has no mode switch,
  // so the default must not send anyone to a Code view. (Asserting only
  // /^Invalid JSON/ above would pass under either default; these two pin the
  // direction.)
  it("defaults to a recovery hint that names no surface-specific affordance", () => {
    render(<JsonTreeView content="{broken" />);
    const notice = screen.getByRole("status").textContent ?? "";
    expect(notice).toContain("Fix it in an external editor.");
    expect(notice).not.toContain("Code view");
  });

  it("lets a surface supply its own recovery hint", () => {
    render(
      <JsonTreeView
        content="{broken"
        recoveryHint="Fix it in Code view or with an external editor."
      />,
    );
    const notice = screen.getByRole("status").textContent ?? "";
    // The lead stays owned by the component; only the clause is supplied.
    expect(notice).toBe(
      "Invalid JSON — showing the raw file. Fix it in Code view or with an external editor.",
    );
  });
});
