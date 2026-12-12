// Shared helpers for tests that drive the protected shell.
//
// The Workspaces listbox used to be a permanently-mounted rail; it now lives
// inside the header workspace button's modal picker. Tests that need to pick a
// workspace go through openWorkspacePicker() instead of reaching for the
// listbox directly, so the "how do I get to the list" knowledge lives in
// exactly one place.

import { fireEvent, screen } from "@testing-library/react";

/**
 * Open the header's workspace picker and return its Workspaces listbox.
 *
 * Idempotent: when the picker is already open (a test that calls this twice,
 * or one that opened it by hand) the mounted listbox is returned without
 * clicking anything. Selecting a row closes the modal on its own, so the
 * common pick-a-workspace flow leaves no modal behind.
 */
export async function openWorkspacePicker(): Promise<HTMLElement> {
  const existing = screen.queryByRole("listbox", { name: "Workspaces" });
  if (existing !== null) return existing;
  fireEvent.click(await screen.findByTestId("header-workspace-trigger"));
  return await screen.findByRole("listbox", { name: "Workspaces" });
}

/**
 * Open the document inspector on a given tab, and return the tab's button.
 *
 * #406 Phase 2 folded the inspector panels into ONE 340px rail with a tab
 * row (now Comments and History), so the header icon toggles became one
 * button plus tabs. This is the one place that knows the new shape.
 *
 * `await openInspectorTab("History")` replaces
 * `fireEvent.click(getByRole("button", { name: "Version history" }))`.
 */
export async function openInspectorTab(
  name: "Comments" | "History"
): Promise<HTMLElement> {
  if (screen.queryByRole("tablist", { name: "Inspector" }) === null) {
    // A document with no markers (JSON, gref) draws no comment count, so its
    // rail control is the History one instead.
    const opener =
      screen.queryByRole("button", { name: /Comments, \d+ open/ }) ??
      (await screen.findByRole("button", { name: "Version history" }));
    fireEvent.click(opener);
  }
  const tab = await screen.findByRole("tab", { name });
  if (tab.getAttribute("aria-selected") !== "true") fireEvent.click(tab);
  return tab;
}

/** Close the inspector rail, whichever tab it is showing. */
export async function closeInspector(): Promise<void> {
  if (screen.queryByRole("tablist", { name: "Inspector" }) === null) return;
  fireEvent.click(await screen.findByRole("button", { name: /Comments, \d+ open/ }));
}

/**
 * Wait for the protected shell to be mounted and interactive, WITHOUT opening
 * the workspace picker. The header's workspace button is the signal — it
 * renders as soon as the shell does. For tests that only needed the old rail's
 * presence as a "shell is up" barrier before touching the Files tree.
 */
export async function waitForShell(): Promise<HTMLElement> {
  return await screen.findByTestId("header-workspace-trigger");
}
