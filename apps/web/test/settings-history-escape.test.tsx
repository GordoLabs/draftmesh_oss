// @vitest-environment jsdom
//
// Settings and browser history / Escape:
//   - only opening Settings pushes; close and section switches replace, so
//     browser Back never reopens Settings;
//   - Escape with the avatar menu open over Settings closes only the menu.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSettingsRoute, writeSettingsRoute } from "../src/settings/settings-route";
import { SettingsPanel } from "../src/settings/settings-panel";
import { SettingsMenu } from "../src/ui/settings-menu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("writeSettingsRoute history entries", () => {
  it("pushes on open, replaces on section switch and on close", () => {
    window.history.replaceState(null, "", "/?openWs=W1");
    const push = vi.spyOn(window.history, "pushState");
    const replace = vi.spyOn(window.history, "replaceState");

    writeSettingsRoute("members");
    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();

    writeSettingsRoute("policy");
    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(readSettingsRoute()).toBe("policy");

    writeSettingsRoute(null);
    expect(push).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readSettingsRoute()).toBeNull();
    expect(window.location.search).toBe("?openWs=W1");
  });

  it("closing from the panel leaves no Settings entry for Back to return to", () => {
    window.history.replaceState(null, "", "/");
    const start = window.history.length;
    writeSettingsRoute("members"); // open: one entry
    writeSettingsRoute("agents");
    writeSettingsRoute(null);
    expect(window.history.length).toBe(start + 1);
  });
});

describe("Escape with the avatar menu open over Settings", () => {
  it("closes the menu only; Settings stays open", () => {
    const onClose = vi.fn();
    render(
      <>
        <SettingsMenu account={{ email: "ada@example.com" }} />
        <SettingsPanel
          sections={[{ id: "members", label: "Members", render: () => <p>members</p> }]}
          active="members"
          onSelect={() => {}}
          onClose={onClose}
        />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /account|ada/i }));
    expect(screen.getByRole("dialog", { name: "Account" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Account" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // The next Escape (menu closed) leaves Settings.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
