import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";

// The wide canvas centres prose at a 42rem measure inside a wider card. A table
// must start at that prose's left edge, not at the card's; only a table that
// cannot fit to the right of it, even with its cells wrapped, may use the whole
// card. Layout, so it needs a real browser and the app's own stylesheet.

const STYLES = fileURLToPath(new URL("../src/styles.css", import.meta.url));

test("tables start at the prose's left edge on the wide canvas", async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto("/?mount=pm-view&seed=tables");
  await page.evaluate((path) => import(/* @vite-ignore */ `/@fs${path}`), STYLES);
  await page.getByTestId("pm-host").evaluate((el) => el.setAttribute("data-dm-wide-canvas", ""));
  await expect(page.locator(".ProseMirror table")).toHaveCount(4);
  await expect(page.locator('.pm-island[data-kind="Table"] table')).toHaveCount(1);

  const { prose, tables, card } = await page.evaluate(() => {
    const box = (el: Element) => el.getBoundingClientRect();
    return {
      prose: box(document.querySelector(".ProseMirror > p")!).left,
      tables: [...document.querySelectorAll(".ProseMirror table")].map((t) => box(t).left),
      card: box(document.querySelector(".ProseMirror")!),
    };
  });
  expect(prose - card.left).toBeGreaterThan(100);
  const [small, locked, wordy, overWide] = tables;
  expect(small).toBeCloseTo(prose, 0);
  expect(locked).toBeCloseTo(prose, 0);
  expect(wordy).toBeCloseTo(prose, 0);
  expect(overWide).toBeCloseTo(card.left, 0);
});
