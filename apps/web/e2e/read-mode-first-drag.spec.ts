import { test, expect } from "@playwright/test";

// QA regression (2026-07-03, ENH-3a): the FIRST click-drag text selection
// after opening a document in Read/Comment mode was silently wiped —
// window.getSelection() anchored at the right spot but stayed collapsed, no
// highlight — while an identical retry immediately afterward worked fine.
//
// Root cause (CM6 era): the rendered CodeMirror surface reconciled its own
// selection with the click point on a freshly-mounted view WHILE the mouse
// button was down, which cancelled the browser's drag-extend tracking.
//
// #1460 U4 (spec §7 item 12): Read is now the read-only ProseMirror surface
// (`editable: false`). Its first drag must form and keep a native selection
// just the same — document-view's ReadSelectionMenu reads that DOM selection —
// so this spec drives the `pm-view` harness with real mouse events against a
// real browser Selection, which jsdom cannot faithfully reproduce.
test("first click-drag selection in Read/Comment mode is never wiped, across repeated fresh loads", async ({
  page,
}) => {
  for (let i = 0; i < 3; i++) {
    await page.goto("/?mount=pm-view");
    const host = page.locator('[data-testid="pm-host"] .ProseMirror');
    const para = host.getByText("The quick brown fox.", { exact: false }).first();
    await para.waitFor({ state: "visible" });

    const box = await para.boundingBox();
    if (!box) throw new Error("read-mode-first-drag: paragraph has no bounding box");
    const y = box.y + box.height / 2;

    // One human-paced drag from the left edge of the paragraph rightward —
    // no prior interaction with this fresh editor.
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

    const sel = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(sel.trim().length, `iteration ${i}: first drag after a fresh load should select text`).toBeGreaterThan(3);
  }
});
