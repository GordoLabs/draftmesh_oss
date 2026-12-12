import { test, expect } from "@playwright/test";

// Real-browser guard for the opaque-document viewer shell (#141): opening a
// binary-format document through the REAL App tree (opaque-doc-app.tsx
// harness — deep-link boot, ProtectedShell routing, the shell itself, all
// wired exactly like production against an in-page fake daemon) renders the
// shell chrome instead of the CM6 editor, honors the lazy-bytes invariant,
// and degrades every renderer-side failure to the mandated fallback.
//
// Runs on the DEFAULT daemon-free config (`pnpm --filter @draftmesh/web e2e`)
// — no Docker, no daemon.

const BASE = "/?mount=opaque-doc-app&openWs=ws-e2e-opaque&doc=report.docx";
// The harness fixture's byte length (RAW_BYTES in opaque-doc-app.tsx).
const BYTE_COUNT = 24;

test("opening a binary doc renders the shell — title bar with size, Download, History — and no CM6", async ({
  page,
}) => {
  await page.goto(BASE);
  const shell = page.locator("[data-dm-opaque-shell]");
  await expect(shell).toBeVisible();

  // Title bar: filename, format label, human-readable size from the metadata
  // envelope alone (no byte fetch happened — asserted in the fallback test).
  await expect(shell.locator("[data-dm-doc-title]")).toContainText("report.docx");
  await expect(shell.locator("[data-dm-doc-title]")).toContainText("DOCX");
  await expect(shell.locator("[data-dm-doc-title]")).toContainText("24 B");
  await expect(shell.locator("[data-dm-opaque-download]")).toBeVisible();
  await expect(shell.getByLabel("Version history")).toBeVisible();

  // INV-1, structurally: no CodeMirror anywhere in the tree.
  await expect(page.locator(".cm-editor")).toHaveCount(0);

  // INV-7: History expands to the shared panel and lists the stubbed version.
  await shell.getByLabel("Version history").click();
  await expect(page.getByText("Saved version")).toBeVisible();
});

test("no renderer registered → the exact fallback copy, and NO ?raw=1 request (INV-5)", async ({
  page,
}) => {
  await page.goto(BASE);
  const fallback = page.locator("[data-dm-opaque-fallback]");
  await expect(fallback).toBeVisible();
  await expect(fallback).toContainText("No preview for this file type");
  await expect(fallback.getByRole("button", { name: "Download" })).toBeVisible();

  const rawFetches = await page.evaluate(
    () => (window as unknown as { __rawFetches: number }).__rawFetches
  );
  expect(rawFetches).toBe(0);
});

test("a registered fixture renderer fills the preview slot from the stubbed bytes", async ({
  page,
}) => {
  await page.goto(`${BASE}&renderer=fixture`);
  const preview = page.getByTestId("fixture-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toHaveText(`docx:report.docx:${BYTE_COUNT}`);
  await expect(page.locator("[data-dm-opaque-fallback]")).toHaveCount(0);

  const rawFetches = await page.evaluate(
    () => (window as unknown as { __rawFetches: number }).__rawFetches
  );
  expect(rawFetches).toBe(1);
});

test("a renderer that throws lands in the fallback, not an error screen", async ({ page }) => {
  await page.goto(`${BASE}&renderer=throwing`);
  const fallback = page.locator("[data-dm-opaque-fallback]");
  await expect(fallback).toBeVisible();
  await expect(fallback).toContainText("No preview for this file type");
  // The shell survived the throw.
  await expect(page.locator("[data-dm-opaque-shell]")).toBeVisible();
  await expect(page.getByText("fixture parse failure")).toHaveCount(0);
});

test("INV-3: zero marker affordances — none of the marker/mode/export hooks exist", async ({
  page,
}) => {
  await page.goto(BASE);
  await expect(page.locator("[data-dm-opaque-shell]")).toBeVisible();

  // The document-view hooks that would betray a marker-ish affordance.
  await expect(page.locator("[data-dm-mode-indicator]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Comments/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Suggesting|Editing/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Form reply/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Export/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
});

test("Download produces a download with the stubbed byte length", async ({ page }) => {
  await page.goto(BASE);
  await expect(page.locator("[data-dm-opaque-shell]")).toBeVisible();

  const downloadPromise = page.waitForEvent("download");
  await page.locator("[data-dm-opaque-download]").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("report.docx");

  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  expect(Buffer.concat(chunks).byteLength).toBe(BYTE_COUNT);
});
