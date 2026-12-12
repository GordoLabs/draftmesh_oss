import { test, expect, type Page } from "@playwright/test";

// Issue #208 part B, verified in a REAL BROWSER because the gesture's
// correctness depends on layout.
//
// A list is ONE block (block-model.ts), so hovering "R1" and hitting 💬 used
// to quote all four requirements back — telling the record that a compliance
// reviewer objected to the list rather than to a sentence. The 💬 hands the
// click the hovered `li`'s own range. #1460 U4 moved the affordance onto the
// ProseMirror View (pm-block-affordances.ts); the `pm-view&seed=list` harness
// mounts it.
//
// The jsdom tests (document-view-inline-comments.test.tsx) fire `mouseover`
// straight at the item, which is not the gesture: a real pointer has to TRAVEL
// from the item to the button. That trip is what the affordance's
// slide-down-beside-the-item behaviour exists to make safe, and jsdom reports
// every rect as 0, so it can neither perform nor falsify it. Hence this spec.

/**
 * Hover an item, then TRAVEL to the 💬 and click it, as a real pointer would.
 *
 * `locator.hover()` teleports — one mouse event at the destination, so nothing
 * between the two points is ever crossed and the whole hazard this spec exists
 * for goes unexercised (verified: with the reposition disabled, a hover()-based
 * version of this spec still passed). `mouse.move(..., { steps })` interpolates,
 * firing mouseover on every element on the way, which is the gesture.
 */
async function commentOnItem(page: Page, label: string): Promise<void> {
  const item = page.locator("li").filter({ hasText: label }).first();
  const itemBox = await item.boundingBox();
  if (itemBox === null) throw new Error(`no geometry for item ${label}`);
  await page.mouse.move(itemBox.x + 8, itemBox.y + itemBox.height / 2, { steps: 8 });

  const btn = page.locator("[data-dm-block-comment-btn]");
  await expect(btn).toBeVisible();
  const btnBox = await btn.boundingBox();
  if (btnBox === null) throw new Error("no geometry for the 💬 affordance");

  await page.mouse.move(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2, { steps: 20 });
  await page.mouse.down();
  await page.mouse.up();
}

test("the 💬 anchors to the hovered list item, not to the whole list", async ({ page }) => {
  await page.goto("/?mount=pm-view&seed=list");
  const host = page.locator('[data-testid="pm-host"] .ProseMirror');
  await expect(host.locator("li")).toHaveCount(4);

  // The item furthest from the button's default top-right position: reaching
  // the affordance from here is the trip that used to re-point the anchor.
  await commentOnItem(page, "R4.");

  const captured = await page.evaluate(() => window.__blockComment ?? null);
  expect(captured).not.toBeNull();
  // The STORED quote is the raw source slice of that ONE item, bullet and bold
  // syntax included — re-anchoring searches source. `anchorDisplayText` is what
  // strips the scaffolding on the way to a human (part C).
  expect(captured!.quote).toBe("- **R4.** Setup is idempotent");
  expect(captured!.quote).not.toContain("R1.");
  expect(captured!.quote).not.toContain("R2.");
  expect(captured!.quote).not.toContain("R3.");
  // The range must not run past its own line into the next item's bullet.
  expect(captured!.quote.endsWith("\n")).toBe(false);
});

test("a middle item anchors to itself, from either direction of travel", async ({ page }) => {
  await page.goto("/?mount=pm-view&seed=list");

  await commentOnItem(page, "R2.");
  let captured = await page.evaluate(() => window.__blockComment ?? null);
  expect(captured!.quote).toBe("- **R2.** Every step is resumable");

  // Approach the same item after having hovered a LOWER one, so the sticky
  // last-hovered-item state has something stale to be wrong about.
  const lower = await page.locator("li").filter({ hasText: "R4." }).first().boundingBox();
  await page.mouse.move(lower!.x + 8, lower!.y + lower!.height / 2, { steps: 8 });
  await commentOnItem(page, "R2.");
  captured = await page.evaluate(() => window.__blockComment ?? null);
  expect(captured!.quote).toBe("- **R2.** Every step is resumable");
});

test("the heading block still anchors to the whole block", async ({ page }) => {
  await page.goto("/?mount=pm-view&seed=list");
  const heading = page.locator(".ProseMirror h1").filter({ hasText: "Setup requirements" }).first();
  const box = await heading.boundingBox();
  await page.mouse.move(box!.x + 8, box!.y + box!.height / 2, { steps: 8 });
  // The 💬 lives in an overlay beside the PM root, not inside the heading.
  const btn = page.locator("[data-dm-block-comment-btn]");
  await expect(btn).toBeVisible();
  const btnBox = await btn.boundingBox();
  await page.mouse.move(btnBox!.x + btnBox!.width / 2, btnBox!.y + btnBox!.height / 2, { steps: 20 });
  await page.mouse.down();
  await page.mouse.up();

  const captured = await page.evaluate(() => window.__blockComment ?? null);
  expect(captured!.quote).toBe("# Setup requirements");
});

test("the 💬 lands beside the item the pointer ENTERS the list on", async ({ page }) => {
  await page.goto("/?mount=pm-view&seed=list");
  const host = page.locator('[data-testid="pm-host"] .ProseMirror');
  await expect(host.locator("li")).toHaveCount(4);

  const first = await page.locator("li").filter({ hasText: "R1." }).first().boundingBox();
  const last = await page.locator("li").filter({ hasText: "R4." }).first().boundingBox();
  if (first === null || last === null) throw new Error("no geometry for the list items");

  // The other cases in this file all creep in from the page origin, so the
  // pointer grazes the list's own box (its margins) a frame before it reaches
  // an `li`: `mouseenter`, which CREATES the affordance, lands first
  // and every later `mouseover` finds a button to reposition. A pointer whose
  // FIRST event inside the list is already on an item — one big move, a
  // scroll under a stationary pointer, an entry from an adjacent pane — fires
  // them the other way round: per UI Events, `mouseover` on the deepest target
  // precedes `mouseenter` on its ancestors. Hence the deliberate single-step
  // move here (no `steps`, so exactly one mousemove, at the destination).
  // The button did not exist yet at that first `mouseover`, so nothing
  // repositioned it and it stayed pinned to the block's top-right, beside R1.
  // Reaching for it there drags the pointer back up over the earlier items,
  // each one re-pointing the anchor, and the comment is filed against the
  // wrong requirement with no visual cue that it moved.
  await page.mouse.move(last.x + 8, last.y + last.height + 240);
  await page.mouse.move(last.x + 8, last.y + last.height / 2);

  const btn = page.locator("[data-dm-block-comment-btn]");
  await expect(btn).toBeVisible();
  const btnBox = await btn.boundingBox();
  if (btnBox === null) throw new Error("no geometry for the 💬 affordance");
  // Beside R4, not beside R1: the affordance must be level with the item it
  // will actually quote before the pointer starts travelling towards it.
  expect(Math.abs(btnBox.y - last.y)).toBeLessThan(last.height);
  expect(Math.abs(btnBox.y - first.y)).toBeGreaterThan(last.height);

  // And the trip to it must not re-point the anchor on the way.
  await page.mouse.move(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2, { steps: 20 });
  await page.mouse.down();
  await page.mouse.up();
  const captured = await page.evaluate(() => window.__blockComment ?? null);
  expect(captured!.quote).toBe("- **R4.** Setup is idempotent");
});

