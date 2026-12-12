import { test, expect } from "@playwright/test";

test("harness serves and mounts in a real browser", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("harness-empty")).toHaveText("no mount");
});
