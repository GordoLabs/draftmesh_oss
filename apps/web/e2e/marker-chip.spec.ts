import { test, expect } from "@playwright/test";

// #1460 U4: a marker on the two surfaces a markdown document can show.
//
//  - View (the read-only ProseMirror surface): the marker never shows as raw
//    bytes; it is drawn as ONE in-place chip node (`.dm-marker-chip`,
//    pm-marker-chips.ts / pm-schema.ts's `markerChipGlyph`).
//  - Code (the CodeMirror buffer, the raw markdown): the marker's bytes ARE
//    the displayed text, verbatim, with no chip decoration at all.
//
// The `pm-view&seed=marker` harness mounts the PM View with a "Code" toggle
// that swaps in the CM code surface over the same bytes, as document-view does.
test("a marker is a chip in View, and its raw bytes are visible verbatim in Code", async ({ page }) => {
  await page.goto("/?mount=pm-view&seed=marker");
  const pm = page.locator('[data-testid="pm-host"] .ProseMirror');

  await expect(pm).toContainText("brown fox.");
  await expect(pm).not.toContainText("@draftmesh");
  await expect(pm).not.toContainText("<!--");
  await expect(pm.locator(".dm-marker-chip")).toHaveCount(1);

  await page.getByRole("button", { name: "Code" }).click();
  const code = page.locator('[data-testid="cm-code"] .cm-content');
  await expect(code).toContainText("@draftmesh");
  await expect(code).toContainText("<!--");
  await expect(code.locator(".dm-marker-chip")).toHaveCount(0);
});
