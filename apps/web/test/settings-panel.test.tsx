// @vitest-environment jsdom
//
// SettingsPanel chrome. Invariants asserted here:
//   1. Nav buttons render in the given order, with aria-current on the active one.
//   2. Clicking a nav button calls onSelect with its id.
//   3. An `active` not in `sections` falls back to the first section.
//   4. Back and Escape call onClose; Escape inside a field does not.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel, type SettingsSectionDef } from "../src/settings/settings-panel";

const sections: SettingsSectionDef[] = [
  { id: "members", label: "Members", render: () => <p>members body</p> },
  {
    id: "agents",
    label: "Agents",
    render: () => (
      <div>
        <p>agents body</p>
        <input aria-label="Agent name" />
        <select aria-label="Agent role">
          <option>reader</option>
        </select>
        <textarea aria-label="Notes" />
      </div>
    ),
  },
  { id: "storage", label: "Storage", render: () => <p>storage body</p> },
];

function setup(active: SettingsSectionDef["id"], list: readonly SettingsSectionDef[] = sections) {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(<SettingsPanel sections={list} active={active} onSelect={onSelect} onClose={onClose} />);
  return { onSelect, onClose };
}

afterEach(cleanup);

describe("SettingsPanel", () => {
  it("is a section titled Settings with nav buttons in order and the active one current", () => {
    setup("agents");
    const region = screen.getByRole("region", { name: "Settings" });
    expect(region.tagName).toBe("SECTION");
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const buttons = within(nav)
      .getAllByRole("button")
      .filter((b) => b.textContent !== "← Back to documents");
    expect(buttons.map((b) => b.textContent)).toEqual(["Members", "Agents", "Storage"]);
    expect(buttons.map((b) => b.getAttribute("aria-current"))).toEqual([null, "page", null]);
    expect(screen.getByText("agents body")).toBeTruthy();
    expect(screen.queryByText("members body")).toBeNull();
  });

  it("clicking a nav button calls onSelect with its id", () => {
    const { onSelect } = setup("members");
    fireEvent.click(screen.getByRole("button", { name: "Storage" }));
    expect(onSelect).toHaveBeenCalledWith("storage");
  });

  it("an active id not in sections falls back to the first section", () => {
    setup("policy");
    expect(screen.getByText("members body")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Members" }).getAttribute("aria-current")).toBe("page");
  });

  it("renders the chrome with no sections without throwing", () => {
    setup("members", []);
    expect(screen.getByRole("region", { name: "Settings" })).toBeTruthy();
  });

  it("Back to documents calls onClose", () => {
    const { onClose } = setup("members");
    fireEvent.click(screen.getByRole("button", { name: "← Back to documents" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape calls onClose, from the body or a button", () => {
    const { onClose } = setup("members");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("button", { name: "Members" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("Escape inside an input, select or textarea does not call onClose", () => {
    const { onClose } = setup("agents");
    fireEvent.keyDown(screen.getByLabelText("Agent name"), { key: "Escape" });
    fireEvent.keyDown(screen.getByLabelText("Agent role"), { key: "Escape" });
    fireEvent.keyDown(screen.getByLabelText("Notes"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stops listening after unmount", () => {
    const { onClose } = setup("members");
    cleanup();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("collapses the nav to a horizontal row below md", () => {
    setup("members");
    const region = screen.getByRole("region", { name: "Settings" });
    expect(region.className).toMatch(/\bflex-col\b/);
    expect(region.className).toMatch(/\bmd:flex-row\b/);
    const list = within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("list");
    expect(list.className).toMatch(/\bflex-row\b/);
    expect(list.className).toMatch(/\boverflow-x-auto\b/);
    expect(list.className).toMatch(/\bmd:flex-col\b/);
  });
});
