import { test, expect, type Page } from "@playwright/test";

// Real-browser guard for the Cmd/Ctrl-K command palette (SEARCH Phase B),
// driven against the REAL App tree — the accelerator in ProtectedShell, the
// palette, the client-side name ranking, the debounced text search, and the
// pendingOffset reveal inside DocumentView, all wired exactly like production
// with only the daemon faked in-page (e2e/harness/search-palette-app.tsx).
//
// A short viewport keeps "## Rollback Procedure" below the fold on load
// without a huge document. #1460 U4: View is the read-only ProseMirror
// surface, whose headings carry no `id`; the target is found by its text, and
// the transient highlight is PM's own node decoration (pm-section-highlight.ts).
//
// NOTE on styling: the harness page (e2e/harness/index.html) deliberately does
// NOT import the app stylesheet — only guest.html does, see the comment in
// vite.harness.config.ts. So these assertions are about roles, text, and
// classes, never computed style or geometry of the overlay itself. The
// document scroll IS asserted, because the app drives it in JS and it works
// without CSS (as section-deep-link.spec.ts already relies on).

test.use({ viewport: { width: 1024, height: 300 } });

const BOOT_URL = "/?mount=search-palette-app&openWs=ws-e2e-search";

const palette = (page: Page) => page.locator("[data-dm-command-palette]");
const paletteInput = (page: Page) =>
  page.getByRole("combobox", { name: "Search file names, text, and related passages in this workspace" });

/** Wait for the shell to finish booting the fake daemon, so Cmd-K is pressed
 *  against a mounted ProtectedShell with a workspace already selected.
 *
 *  Waiting for the workspace ROW (not just the header) is the load-bearing
 *  part: it only renders once GET /v1/workspaces has landed, which is also
 *  what the `?openWs=` auto-select effect keys off. Opening the palette before
 *  that would mount it with `ws === null`, where the input renders `readOnly`
 *  and there is nothing to search. */
async function bootShell(page: Page): Promise<void> {
  await page.goto(BOOT_URL);
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();
  await expect(page.getByRole("button", { name: "e2e-search", exact: true })).toBeVisible();
}

/** Open the palette with the accelerator and wait for the input to take focus
 *  (it lands in a requestAnimationFrame — typing or pressing Escape before
 *  that goes nowhere, since the dialog handles keys via React onKeyDown on the
 *  focused descendant). */
async function openPalette(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette(page)).toBeVisible();
  await expect(paletteInput(page)).toBeFocused();
}

test("Cmd/Ctrl-K opens the command palette", async ({ page }) => {
  await bootShell(page);
  await expect(palette(page)).toHaveCount(0);

  await openPalette(page);

  const dialog = palette(page);
  await expect(dialog).toHaveAttribute("role", "dialog");
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(dialog.getByRole("heading", { name: "Files" })).toBeVisible();
});

test("a file-name fragment shows a Files hit, and Enter opens that document", async ({ page }) => {
  await bootShell(page);
  await openPalette(page);

  // "meeting" matches notes/meeting-notes.md by path only — the fake search
  // endpoint answers a zero-hit `loaded` result for it, so the single row in
  // the list is the client-side Files hit. Opening the palette is also what
  // warms the doc list here: the Files pane starts collapsed in this harness,
  // so this exercises the paletteOpen-gated ensureWorkspace path.
  await paletteInput(page).fill("meeting");

  const fileRows = page.locator('[data-dm-palette-row="name"]');
  await expect(fileRows).toHaveCount(1);
  await expect(fileRows.first()).toContainText("meeting-notes.md");

  await page.keyboard.press("Enter");

  await expect(palette(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Meeting notes", level: 1 })).toBeVisible();
});

test("a prose query shows a Text match with a snippet, and Enter opens the document scrolled to the offset", async ({
  page,
}) => {
  // The transient highlight lives ~1200ms (document-view.tsx's
  // sectionHighlightTimeoutRef) — under parallel worker load the entire window
  // can elapse between two polls. Record via MutationObserver installed before
  // any page script, exactly as section-deep-link.spec.ts does (including the
  // DOMContentLoaded deferral: observing before the parser has created
  // document.documentElement is a silent no-op, not merely early).
  await page.addInitScript(() => {
    (window as unknown as { __sawHighlight: boolean }).__sawHighlight = false;
    document.addEventListener("DOMContentLoaded", () => {
      const observer = new MutationObserver(() => {
        const lit = Array.from(document.querySelectorAll(".ProseMirror h2.dm-section-highlight")).some((el) =>
          (el.textContent ?? "").includes("Rollback Procedure")
        );
        if (lit) (window as unknown as { __sawHighlight: boolean }).__sawHighlight = true;
      });
      observer.observe(document.documentElement, {
        subtree: true,
        attributes: true,
        attributeFilter: ["class"],
        childList: true,
      });
    });
  });

  await bootShell(page);
  await openPalette(page);

  // "rollback" matches no path (the name half stays empty), so the only row is
  // the debounced text hit from POST /v1/workspaces/{ws}/search.
  await paletteInput(page).fill("rollback");

  const textRows = page.locator('[data-dm-palette-row="text"]');
  await expect(textRows).toHaveCount(1);
  await expect(textRows.first()).toContainText("runbook.md");
  await expect(textRows.first()).toContainText("revert the release");
  await expect(page.locator('[data-dm-palette-row="name"]')).toHaveCount(0);

  await page.keyboard.press("Enter");
  await expect(palette(page)).toHaveCount(0);

  // The document opened...
  await expect(page.getByRole("heading", { name: "Runbook", level: 1 })).toBeVisible();

  // ...and the app really scrolled to the hit offset: the target heading's box has
  // to settle inside the viewport (revealSection centers it with a smooth
  // scroll, so poll rather than read the box once).
  const target = page.locator(".ProseMirror h2", { hasText: "Rollback Procedure" });
  await expect(target).toBeVisible();
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  await expect
    .poll(async () => (await target.boundingBox())?.y ?? -1, { timeout: 5_000 })
    .toBeLessThanOrEqual(viewport!.height);
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  if (box !== null) {
    expect(box.y).toBeGreaterThanOrEqual(0);
  }

  // The transient highlight must have been applied at some point...
  //
  // SCOPE: this fixture's hit offset lands ON the `## Rollback Procedure`
  // heading line — the case a real text search produces for a term that occurs
  // in a heading. A hit landing mid-paragraph is scroll-only (see the
  // pendingOffset consume effect in document-view.tsx); this spec makes no
  // claim about that case.
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __sawHighlight: boolean }).__sawHighlight), {
      timeout: 5_000,
    })
    .toBe(true);
  // ...and must have cleared again by now (it auto-removes after ~1200ms).
  await expect(target).not.toHaveClass(/dm-section-highlight/);
});

test("Escape closes the palette and returns focus to where it was", async ({ page }) => {
  await bootShell(page);

  // Focus a KNOWN element first. Opening from a fresh page would leave
  // document.activeElement as <body>, whose .focus() is a no-op — the
  // restore-focus assertion would then pass without proving anything.
  const notifications = page.getByRole("button", { name: "Notifications" });
  await notifications.focus();
  await expect(notifications).toBeFocused();

  await openPalette(page);
  await page.keyboard.press("Escape");

  await expect(palette(page)).toHaveCount(0);
  await expect(notifications).toBeFocused();
});
