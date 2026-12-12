import { test, expect } from "@playwright/test";

// Task 2.4, ported to the ProseMirror View by #1460 U4 (spec §7 item 9): the
// comment-chip margin is positioned from the surface's own geometry
// (margin-geometry.ts's `pmMarginGeometry`: `coordsAtPos` at the marker's
// resolved anchor), not from a DOM walk over rendered markdown. The
// `pm-view&seed=marker` harness (e2e/harness/pm-view.tsx) mounts the read-only
// PM surface over a doc that already holds one open comment marker on
// "brown", with AnnotationMargin beside it.

test("annotation chip renders in the margin near its anchor and Resolve reaches the store", async ({
  page,
}) => {
  await page.goto("/?mount=pm-view&seed=marker");
  const host = page.locator('[data-testid="pm-host"] .ProseMirror');
  await expect(host).toBeVisible();

  // The marker's bytes are never shown as text: the PM surface draws it as an
  // in-place chip node, never as its envelope.
  await expect(host).not.toContainText("@draftmesh");
  await expect(host).not.toContainText("<!--");

  const chip = page.getByRole("listitem");
  await expect(chip).toBeVisible();

  // Vertical proximity: the chip lands beside the anchor paragraph, not at
  // some default/zero offset.
  const anchorBox = await host.locator("p").filter({ hasText: "brown fox." }).first().boundingBox();
  const chipBox = await chip.boundingBox();
  expect(anchorBox).not.toBeNull();
  expect(chipBox).not.toBeNull();
  expect(Math.abs(chipBox!.y - anchorBox!.y)).toBeLessThan(100);

  // Resolve: one click from the chip's "Thread actions" menu, with an Undo
  // strip as the safety net (#406; annotation-chip.tsx). The two-step
  // arm/confirm this spec once drove is gone.
  await chip.getByRole("button", { name: "Thread actions" }).click();
  await chip.getByRole("menuitem", { name: "Resolve", exact: true }).click();

  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __receivedMarkerOps?: Array<Record<string, unknown>> }).__receivedMarkerOps
      )
    )
    .toEqual(expect.arrayContaining([expect.objectContaining({ markerId: "seed-1", status: "resolved" })]));
});
