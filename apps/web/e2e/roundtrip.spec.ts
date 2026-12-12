import { test, expect } from "@playwright/test";

// P1-1: whole-document editing now happens exclusively in the "code"
// surface (editor-state.ts) — a plain CM6 buffer, no block widgets at all.
// This bare `?mount=editor-code` harness mounts that surface directly (no
// App chrome), exercising createEditorState's code-view extension config on
// its own.
//
// The second test below folds in the surviving half of the retired
// local-daemon type-over-selection spec (BUG-2026-07-03 dblclick-edit
// corruption): that bug was specifically CM6's `applyDOMChange` trusting a
// garbage DOM-read selection after a gesture landed inside an atomic
// per-block widget's own coordinate space — a class of bug that is now
// structurally impossible (code view has no widgets at all; every position
// in the buffer is a real, single-flat-buffer CM6 offset, so there is no
// "which block's coordinate space" ambiguity left to corrupt). What still
// deserves a regression guard in THIS app's own code-view config is the
// mundane case a real user hits constantly: replacing a selection with typed
// text must touch only that selection, never spill into a neighboring block.
// Host round-trip fidelity for an edit is the e2e-cloud specs' job, so this
// stays a lightweight in-page check.
test("editing one block leaves all other bytes verbatim", async ({ page }) => {
  await page.goto("/?mount=editor-code");
  const host = page.locator('[data-testid="cm-host"]');
  await expect(host).toContainText("Beta paragraph.");
  const before: string = await page.evaluate(() => (window as any).__cm.state.doc.toString());

  await host.locator(".cm-line").filter({ hasText: "Beta paragraph." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");

  const after: string = await page.evaluate(() => (window as any).__cm.state.doc.toString());
  expect(after).toContain("# Title"); // heading untouched, verbatim
  expect(after).toContain("Alpha paragraph."); // other paragraph untouched
  expect(after).toContain("Beta paragraph.!"); // only this block changed
  expect(after).toContain("Gamma paragraph."); // other paragraph untouched
  expect(after.length).toBe(before.length + 1); // exactly one byte added
});

test("typing over a selection replaces only that selection — no cross-block splice", async ({ page }) => {
  await page.goto("/?mount=editor-code");
  const host = page.locator('[data-testid="cm-host"]');
  await expect(host).toContainText("Beta paragraph.");

  await host.locator(".cm-line").filter({ hasText: "Beta paragraph." }).click();
  await page.keyboard.press("Home");
  for (let i = 0; i < "Beta".length; i++) {
    await page.keyboard.press("Shift+ArrowRight");
  }
  await page.keyboard.type("REPLACED");

  const after: string = await page.evaluate(() => (window as any).__cm.state.doc.toString());
  expect(after).toContain("REPLACED paragraph.");
  expect(after).not.toContain("Beta paragraph.");
  // Every other block is byte-intact — no mid-word splice anywhere.
  expect(after).toContain("# Title");
  expect(after).toContain("Alpha paragraph.");
  expect(after).toContain("Gamma paragraph.");
});
