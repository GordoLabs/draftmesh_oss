import { test, expect } from "@playwright/test";

// Real-browser guard for the section deep-link feature: opening a
// `?openWs=&doc=#section` URL (the shape "Copy link to section" produces)
// against the REAL App tree (deep-link-app.tsx harness — workspace picker,
// document-view, boot reader, all wired exactly like production, just with
// an in-page fake daemon instead of a real one) scrolls the target section
// into view and applies the transient highlight, then removes it again.
//
// A short viewport (see test.use below) keeps "## Second Section" below the
// fold on initial load without needing a huge document. A real scroll still
// has to happen for the assertions below to hold.
//
// #1460 U4: View is the read-only ProseMirror surface. PM headings carry no
// `id` (deliberately — stamped attributes on live nodes go stale), so the
// target is found by its text, and the transient highlight is PM's own node
// decoration (pm-section-highlight.ts), the `dm-section-highlight` class on the
// heading's element.
test.use({ viewport: { width: 1024, height: 300 } });

const DEEP_LINK_URL = "/?mount=deep-link-app&openWs=ws-e2e-deep-link&doc=guide.md#second-section";

/** The "## Second Section" heading on the PM surface. */
const SECOND_HEADING = ".ProseMirror h2";
const SECOND_TEXT = "Second Section";

/** Records on `window.__sawHighlight` whether the target heading EVER carried
 *  the transient highlight (an init script: it runs before any page script). */
function recordHighlight(): void {
  (window as unknown as { __sawHighlight: boolean }).__sawHighlight = false;
  // Wait for DOMContentLoaded before calling `.observe()`: attaching before
  // the parser has created `document.documentElement` (verified live — an
  // `addInitScript` runs before ANY DOM exists on a fresh navigation) is a
  // silent no-op, not merely "early" — the observer never fires at all.
  // DOMContentLoaded is still far ahead of the React app's own data fetch +
  // mount, so nothing is missed.
  document.addEventListener("DOMContentLoaded", () => {
    const observer = new MutationObserver(() => {
      const lit = Array.from(document.querySelectorAll(".ProseMirror h2.dm-section-highlight")).some((el) =>
        (el.textContent ?? "").includes("Second Section")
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
}

test("opening a section deep-link scrolls the target section into view and applies the transient highlight", async ({
  page,
}) => {
  // The highlight is transient (~1200ms, document-view.tsx's
  // sectionHighlightTimeoutRef) — under parallel test-worker load, the whole
  // window it's present for can elapse between two `expect(...).toHaveClass`
  // polls. Install a MutationObserver BEFORE navigation (an init script runs
  // ahead of any page script) that records, on `window`, whether the target
  // heading was EVER seen carrying `dm-section-highlight` — so the assertion
  // below can't miss a highlight window shorter than a poll interval, no
  // matter how loaded the machine is. (A PM decoration may re-render the
  // node, hence `childList` as well as `class`.)
  await page.addInitScript(recordHighlight);

  await page.goto(DEEP_LINK_URL);

  const target = page.locator(SECOND_HEADING, { hasText: SECOND_TEXT });
  await expect(target).toBeVisible();

  // Real scroll: the heading's bounding box must actually settle within the
  // viewport (revealSection uses `block: "center"`, `behavior: "smooth"` —
  // poll rather than reading the box once immediately since the scroll
  // animation takes a moment to finish).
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
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __sawHighlight: boolean }).__sawHighlight), {
      timeout: 3_000,
    })
    .toBe(true);
  // ...and must have cleared again by now (it auto-removes after ~1200ms).
  await expect(target).not.toHaveClass(/dm-section-highlight/);
});

test("a fragment that does not resolve shows the non-blocking notice and does not scroll", async ({ page }) => {
  await page.goto(
    "/?mount=deep-link-app&openWs=ws-e2e-deep-link&doc=guide.md#this-section-does-not-exist"
  );

  await expect(page.locator("[data-dm-section-not-found]")).toBeVisible();
  // The doc opens at the top — the first heading is what's in view, not the
  // (nonexistent) target.
  await expect(page.getByRole("heading", { name: "Guide", level: 1 })).toBeVisible();
});

// ---------------------------------------------------------------------------
// Issue #47: the PRODUCE side, round-tripped into the consume side. Hover the
// target heading in a real browser, click the 🔗 affordance, read the real
// clipboard, then navigate to the produced link and assert the existing
// consume behavior (scroll + transient highlight) fires for it. Everything
// above only ever navigated to hand-written URLs — nothing e2e had ever
// clicked the produce affordance.
// ---------------------------------------------------------------------------

test("heading-hover 🔗 copies a link that round-trips through the consume path", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  // Open the document with NO fragment — plain doc view.
  await page.goto("/?mount=deep-link-app&openWs=ws-e2e-deep-link&doc=guide.md");
  const target = page.locator(SECOND_HEADING, { hasText: SECOND_TEXT });
  await expect(target).toBeAttached();

  // Hover the heading; the 🔗 affordance (pm-block-affordances.ts) is created
  // on hover, in an overlay beside the PM root rather than inside the heading.
  await target.hover();
  const linkBtn = page.locator("[data-dm-heading-link-btn]");
  await expect(linkBtn).toBeVisible();
  await linkBtn.click();

  // The REAL clipboard now holds the produced deep link.
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const copiedUrl = new URL(copied);
  expect(copiedUrl.searchParams.get("openWs")).toBe("ws-e2e-deep-link");
  expect(copiedUrl.searchParams.get("doc")).toBe("guide.md");
  expect(copiedUrl.hash).toBe("#second-section");

  // Consume the PRODUCED values on a FRESH page — recipient fidelity, and a
  // hard technical requirement: navigating the producer page to a URL that
  // differs only in the #fragment is a SAME-DOCUMENT navigation (verified
  // live — the app never re-boots, the boot deep-link reader never runs, and
  // Chromium's native hash scroll imitates the reveal). The recipient page
  // shares the context's origin storage, so clear the producer's remembered
  // workspace/doc state first, like a recipient who has never visited.
  // buildDeepLinkHref mints origin+pathname without the harness's ?mount
  // param (a real deployment has no such param), so re-enter through the
  // harness mount carrying exactly the ws/doc/fragment produced above.
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  const recipient = await context.newPage();
  // Same MutationObserver as the consume test above: the transient highlight
  // is the assertion that proves DraftMesh's own revealSection ran — a bare
  // y-position check is satisfied by the browser's native fragment scroll.
  await recipient.addInitScript(recordHighlight);
  await recipient.goto(
    `/?mount=deep-link-app&openWs=${copiedUrl.searchParams.get("openWs")}&doc=${copiedUrl.searchParams.get(
      "doc"
    )}${copiedUrl.hash}`
  );
  const consumed = recipient.locator(SECOND_HEADING, { hasText: SECOND_TEXT });
  await expect(consumed).toBeVisible();
  const viewport = recipient.viewportSize();
  // Bounded on BOTH sides (a heading scrolled past the top must not pass),
  // and a null bounding box must not pass either — mirror the consume test's
  // assertions exactly.
  await expect
    .poll(async () => (await consumed.boundingBox())?.y ?? Number.NEGATIVE_INFINITY, {
      timeout: 5_000,
    })
    .toBeLessThanOrEqual(viewport!.height);
  const box = await consumed.boundingBox();
  expect(box).not.toBeNull();
  if (box !== null) {
    expect(box.y).toBeGreaterThanOrEqual(0);
  }
  // The app's own reveal path ran for the PRODUCED link — not just a browser
  // fragment scroll.
  await expect
    .poll(
      async () =>
        recipient.evaluate(() => (window as unknown as { __sawHighlight: boolean }).__sawHighlight),
      { timeout: 3_000 }
    )
    .toBe(true);
  await recipient.close();
});
