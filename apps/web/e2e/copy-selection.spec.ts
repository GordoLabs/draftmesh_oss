import { test, expect } from "@playwright/test";

// Bug (2026-07-17): copying a text selection made over the rendered document
// view put DIFFERENT text on the clipboard than what was selected.
//
// Root cause (CM6 era): drag-selection over the rendered CodeMirror widgets was
// a NATIVE DOM selection while CM6's `state.selection` stayed collapsed, and
// CM6's own copy handler copied from `state.selection` instead.
//
// #1460 U4 (spec §7 item 12): View is now the read-only ProseMirror surface,
// whose own copy handler serializes the selection (pm-clipboard-text.ts writes
// the plain text a reader selected). This spec keeps the intent — the
// clipboard holds exactly what was selected — on the surface that replaced it.
//
// jsdom can't reproduce a real clipboard copy of a native selection, so like
// read-mode-first-drag this must be driven in a real browser.
test("copying a drag-selection over rendered prose puts the SELECTED text on the clipboard", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // Poison the clipboard first so a silently-failed copy can't pass the test
  // by leaving stale matching content behind.
  await page.goto("/?mount=pm-view");
  await page.evaluate(() => navigator.clipboard.writeText("SENTINEL-NEVER-SELECTED"));

  const host = page.locator('[data-testid="pm-host"] .ProseMirror');
  const para = host.getByText("The quick brown fox.", { exact: false }).first();
  await para.waitFor({ state: "visible" });

  const box = await para.boundingBox();
  if (!box) throw new Error("copy-selection: paragraph has no bounding box");
  const y = box.y + box.height / 2;

  // Same human-paced drag as read-mode-first-drag.spec.ts.
  await page.mouse.move(box.x + 2, y);
  await page.waitForTimeout(80);
  await page.mouse.down();
  await page.waitForTimeout(100);
  const step = Math.min(120, box.width - 4) / 8;
  for (let s = 1; s <= 8; s++) {
    await page.mouse.move(box.x + 2 + s * step, y);
    await page.waitForTimeout(25);
  }
  await page.waitForTimeout(100);
  await page.mouse.up();
  await page.waitForTimeout(150);

  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
  expect(selected.trim().length, "drag should have selected text").toBeGreaterThan(3);

  await page.keyboard.press("ControlOrMeta+c");
  await page.waitForTimeout(150);

  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toBe(selected);
});
