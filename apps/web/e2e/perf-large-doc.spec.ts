import { test, expect } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #1451 U1 — the one-model editor's phone performance harness
// (spec specs/one-model-editor-design.md, phone gate): View on the largest
// document (~340 KB) at phone size must reach first paint under 1.5 s, keep
// the median scroll frame under 16 ms at 4x CPU throttle, and Edit keystrokes
// under 50 ms.
//
// This is a MEASUREMENT, not a gate: it fails only when a surface does not
// mount or a measurement is missing. Threshold verdicts go in the report.
//
//   DM_EDITOR_PERF_DOC=/abs/path/outside/repo.md \
//   [DM_EDITOR_PERF_REPORT=/abs/report.json] \
//     pnpm exec playwright test e2e/perf-large-doc.spec.ts      (from apps/web)
//
// The document is read from a path OUTSIDE the repo and injected at runtime:
// real corpus documents are product content and must never be committed,
// copied into a fixture, or logged. Only sizes and timings are reported.
//
// Reading the numbers: the harness runs under Vite dev (React's development
// build) inside harness.tsx's StrictMode, which renders PmEditor twice and so
// parses the document twice on mount; first paint is therefore pessimistic
// for every surface alike. Scroll
// frames are rAF intervals, quantized to the display's refresh (reported as
// `idleFrameMs`): an unjanked 60 Hz run reads 16.67 ms, not under 16.
//
// CPU throttling (4x, CDP Emulation.setCPUThrottlingRate) is applied before
// navigation, so first paint, scroll and typing are all measured throttled.
//
// U1b (spec D11, progressive projection): a PM surface paints its first
// ~16 KB and hydrates the rest in idle slices. The scroll run starts right
// after first paint, so it is measured DURING hydration; `hydratedMs` is
// mount to the last pending block gone; typing is measured after that; and
// `firstKeystrokeDuringHydrationMs` (pm-edit, a fresh mount) is one keystroke
// typed straight after first paint, which pays for hydrating every remaining
// block first.
//
// FIRST-PAINT GATE (#1460 U4). It was "under 1.5 s AND under 1.2x cm-view",
// measured side by side. U4 deleted the CM6 rendered View, so there is no
// cm-view surface left to measure; the relative arm becomes an ABSOLUTE
// ceiling: the last recorded cm-view first paint on the reference document
// (1.22 s, phone viewport, 4x CPU, Vite dev + StrictMode) x 1.2 = 1,470 ms.
// A surface passes first paint when it is under BOTH 1,470 ms and the 1.5 s
// cap. Re-derive the ceiling (and say so here) if the reference document or
// the measuring setup changes.

const DOC_PATH = process.env.DM_EDITOR_PERF_DOC;
const REPORT_PATH = process.env.DM_EDITOR_PERF_REPORT ?? join(tmpdir(), "editor-perf-report.json");

const SURFACES = ["pm-view", "pm-edit"] as const;
type Surface = (typeof SURFACES)[number];

const THRESHOLDS = {
  firstPaintMs: 1500,
  /** The recorded cm-view baseline (1,220 ms) x 1.2 — see the header. */
  firstPaintCeilingMs: 1470,
  scrollFrameVsIdle: { median: 1.05, p95: 1.5 },
  medianKeystrokeMs: 50,
  p95KeystrokeMs: 100,
} as const;
const CPU_THROTTLE = 4;
const VIEWPORT = { width: 375, height: 812 };
const SCROLL_STEPS = 60;
const TYPED_TEXT = "the quick brown fox "; // 20 characters

interface Dist {
  samples: number;
  median: number;
  p95: number;
}

interface SurfaceResult {
  firstPaintMs: number;
  /** Mount to the last `pendingBlock` gone (PM surfaces); equals first paint when nothing was pending. */
  hydratedMs?: number;
  /** Pending blocks left when the scroll run ended (it starts at first paint). */
  pendingAfterScroll?: number;
  firstKeystrokeDuringHydrationMs?: number;
  scroll: Dist & { scrollerHeightPx: number; scroller: string; idleFrameMs: number };
  keystroke?: Dist;
}

function dist(values: number[]): Dist {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
  const mid = sorted.length / 2;
  const median =
    sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? NaN) + (sorted[mid] ?? NaN)) / 2 : (sorted[Math.floor(mid)] ?? NaN);
  return { samples: sorted.length, median: round(median), p95: round(at(0.95)) };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Scrolls the element that actually scrolls, top to bottom, one equal step per frame. */
async function measureScroll(
  page: Page
): Promise<{ deltas: number[]; scrollerHeightPx: number; scroller: string; idleFrameMs: number }> {
  return page.evaluate(async (steps: number) => {
    const candidates: Element[] = [];
    if (document.scrollingElement) candidates.push(document.scrollingElement);
    document.querySelectorAll(".cm-scroller, .ProseMirror, [data-testid='pm-host'], [data-testid='cm-host']").forEach((el) => {
      candidates.push(el);
      if (el.parentElement) candidates.push(el.parentElement);
    });
    let scroller: Element | null = null;
    let best = 0;
    for (const el of candidates) {
      const range = el.scrollHeight - el.clientHeight;
      if (range <= best) continue;
      // An element with overflow that is not scrollable cannot be the scroller,
      // except the document's own scrolling element.
      if (el !== document.scrollingElement) {
        const oy = getComputedStyle(el).overflowY;
        if (oy !== "auto" && oy !== "scroll") continue;
      }
      best = range;
      scroller = el;
    }
    if (!scroller) throw new Error("no scrolling element found");
    // The display's own frame interval, measured idle: rAF deltas are quantized
    // to it (16.67 ms at 60 Hz), so read the scroll median against this.
    const idle: number[] = [];
    await new Promise<void>((resolve) => {
      let last = -1;
      const tick = (t: number): void => {
        if (last >= 0) idle.push(t - last);
        last = t;
        if (idle.length >= 20) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    idle.sort((a, b) => a - b);
    const idleFrameMs = idle[Math.floor(idle.length / 2)] ?? NaN;
    const target = scroller;
    const max = target.scrollHeight - target.clientHeight;
    target.scrollTop = 0;
    const deltas: number[] = [];
    await new Promise<void>((resolve) => {
      let step = 0;
      let last = -1;
      const frame = (t: number): void => {
        if (last >= 0) deltas.push(t - last);
        last = t;
        if (step >= steps) {
          resolve();
          return;
        }
        step += 1;
        target.scrollTop = Math.round((max * step) / steps);
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    const name =
      target === document.scrollingElement
        ? "document.scrollingElement"
        : `${target.tagName.toLowerCase()}.${(target.className || "").toString().split(/\s+/).join(".")}`;
    return { deltas, scrollerHeightPx: target.scrollHeight, scroller: name, idleFrameMs };
  }, SCROLL_STEPS);
}

/** Places the caret mid-document through the harness's `window.__pm`, then times each keystroke. */
async function measureTyping(page: Page): Promise<number[]> {
  const placed = await page.evaluate(() => {
    type PmEditorInstance = import("@tiptap/core").Editor;
    const dom = document.querySelector(".ProseMirror") as (HTMLElement & { __pmEditor?: PmEditorInstance }) | null;
    const editor = dom?.__pmEditor ?? (window as unknown as { __pm?: PmEditorInstance }).__pm;
    if (!editor) return false;
    const { doc } = editor.state;
    const half = doc.content.size / 2;
    let pos = -1;
    doc.descendants((node, nodePos) => {
      if (pos >= 0) return false;
      if (node.type.name === "paragraph" && node.content.size > 0 && nodePos >= half) {
        pos = nodePos + 1 + node.content.size; // end of the paragraph's text
        return false;
      }
      return true;
    });
    if (pos < 0) return false;
    // Separate commands, not one chain: focusing makes ProseMirror dispatch its
    // own selection transaction, which would leave a chained transaction stale.
    editor.view.focus();
    editor.commands.setTextSelection(pos);
    editor.commands.scrollIntoView();
    const w = window as unknown as { __perfKeys: number[]; __perfPending: number[] };
    w.__perfKeys = [];
    w.__perfPending = [];
    // keydown's timeStamp shares performance.now()'s time origin in Chromium.
    document.addEventListener("keydown", (e) => w.__perfPending.push(e.timeStamp), true);
    document.addEventListener(
      "input",
      () => {
        const t0 = w.__perfPending.shift();
        if (t0 === undefined) return;
        requestAnimationFrame(() => w.__perfKeys.push(performance.now() - t0));
      },
      true
    );
    return true;
  });
  expect(placed, "caret placed in a mid-document paragraph via window.__pm").toBe(true);
  await page.keyboard.type(TYPED_TEXT, { delay: 30 });
  await page.waitForFunction(
    (n: number) => (window as unknown as { __perfKeys?: number[] }).__perfKeys?.length === n,
    TYPED_TEXT.length,
    { timeout: 30_000 }
  );
  return page.evaluate(() => (window as unknown as { __perfKeys: number[] }).__perfKeys);
}

const PENDING_SELECTOR = "[data-pending-block]";

/** Mount to no pending block left, in ms (same mark as first paint). */
async function measureHydrated(page: Page): Promise<number> {
  await page.waitForFunction((sel: string) => document.querySelector(sel) === null, PENDING_SELECTOR, {
    timeout: 120_000,
    polling: 50,
  });
  return page.evaluate(() => {
    const mark = performance.getEntriesByName("perf-mount-start")[0];
    return performance.now() - (mark?.startTime ?? 0);
  });
}

/**
 * pm-edit only, on its own fresh mount: one keystroke at the end of the first
 * paragraph straight after first paint, keydown to the next frame. The input
 * guard hydrates every still-pending block before the key lands.
 */
async function measureFirstKeystroke(browser: Browser, doc: string): Promise<{ ms: number; pendingAtKey: number }> {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.addInitScript((d: string) => {
      (window as unknown as { __DM_PERF_DOC__: string }).__DM_PERF_DOC__ = d;
    }, doc);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
    await page.goto("/?mount=editor-perf&surface=pm-edit");
    await expect(page.getByTestId("perf-ready"), "pm-edit mounted").toBeAttached({ timeout: 120_000 });
    const pendingAtKey = await page.evaluate((sel: string) => {
      type PmEditorInstance = import("@tiptap/core").Editor;
      const dom = document.querySelector(".ProseMirror") as (HTMLElement & { __pmEditor?: PmEditorInstance }) | null;
      const editor = dom?.__pmEditor ?? (window as unknown as { __pm?: PmEditorInstance }).__pm;
      if (!editor) return -1;
      let pos = -1;
      editor.state.doc.descendants((node, nodePos) => {
        if (pos >= 0) return false;
        if (node.type.name === "paragraph" && node.content.size > 0) {
          pos = nodePos + 1 + node.content.size;
          return false;
        }
        return true;
      });
      if (pos < 0) return -1;
      editor.view.focus();
      editor.commands.setTextSelection(pos);
      const w = window as unknown as { __firstKey?: number; __firstKeyDown?: number };
      document.addEventListener("keydown", (e) => (w.__firstKeyDown ??= e.timeStamp), true);
      document.addEventListener(
        "input",
        () => requestAnimationFrame(() => (w.__firstKey ??= performance.now() - (w.__firstKeyDown ?? NaN))),
        true
      );
      return document.querySelectorAll(sel).length;
    }, PENDING_SELECTOR);
    expect(pendingAtKey, "caret placed in the first paragraph").toBeGreaterThanOrEqual(0);
    await page.keyboard.type("x");
    await page.waitForFunction(() => typeof (window as unknown as { __firstKey?: number }).__firstKey === "number", null, {
      timeout: 120_000,
    });
    const ms = await page.evaluate(() => (window as unknown as { __firstKey: number }).__firstKey);
    await cdp.detach();
    return { ms: round(ms), pendingAtKey };
  } finally {
    await context.close();
  }
}

async function measureSurface(browser: Browser, doc: string, surface: Surface): Promise<SurfaceResult> {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.addInitScript((d: string) => {
      (window as unknown as { __DM_PERF_DOC__: string }).__DM_PERF_DOC__ = d;
    }, doc);
    // Experiment knob: extra CSS (for example content-visibility on top-level
    // blocks) injected before the editor mounts, so a rendering idea can be
    // measured without editing the product. Unset in a baseline run.
    const extraCss = process.env.DM_EDITOR_PERF_CSS;
    if (extraCss) {
      await page.addInitScript((css: string) => {
        document.addEventListener("DOMContentLoaded", () => {
          const style = document.createElement("style");
          style.textContent = css;
          document.head.appendChild(style);
        });
      }, extraCss);
    }
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });

    await page.goto(`/?mount=editor-perf&surface=${surface}`);
    await expect(page.getByTestId("perf-ready"), `${surface} mounted`).toBeAttached({ timeout: 120_000 });
    const firstPaintMs = await page.evaluate(() => (window as unknown as { __DM_PERF_READY__?: number }).__DM_PERF_READY__);
    expect(typeof firstPaintMs, `${surface} first paint recorded`).toBe("number");

    const scroll = await measureScroll(page);
    expect(scroll.deltas.length, `${surface} scroll frames`).toBe(SCROLL_STEPS);
    const pendingAfterScroll = await page.evaluate((sel: string) => document.querySelectorAll(sel).length, PENDING_SELECTOR);
    const hydratedMs = round(await measureHydrated(page));

    const result: SurfaceResult = {
      firstPaintMs: round(firstPaintMs as number),
      scroll: {
        ...dist(scroll.deltas),
        scrollerHeightPx: scroll.scrollerHeightPx,
        scroller: scroll.scroller,
        idleFrameMs: round(scroll.idleFrameMs),
      },
      hydratedMs,
      pendingAfterScroll,
    };
    if (surface === "pm-edit") {
      const keys = await measureTyping(page);
      expect(keys.length, "pm-edit keystroke samples").toBe(TYPED_TEXT.length);
      result.keystroke = dist(keys);
    }
    await cdp.detach();
    return result;
  } finally {
    await context.close();
  }
}

test.describe("editor performance on a large document (phone, 4x CPU)", () => {
  test.skip(!DOC_PATH, "set DM_EDITOR_PERF_DOC to a markdown file outside the repo");

  test("pm-view and pm-edit: first paint, scroll frames, keystrokes", async ({ browser }) => {
    test.setTimeout(10 * 60_000);
    const doc = readFileSync(DOC_PATH!, "utf8");
    const surfaces: Partial<Record<Surface, SurfaceResult>> = {};
    for (const surface of SURFACES) {
      surfaces[surface] = await measureSurface(browser, doc, surface);
    }
    const first = await measureFirstKeystroke(browser, doc);
    surfaces["pm-edit"]!.firstKeystrokeDuringHydrationMs = first.ms;
    const pendingAtFirstKeystroke = first.pendingAtKey;

    // One display-refresh reference for every surface: a surface that janks
    // while idle must not raise its own bar.
    const idleRefs = Object.values(surfaces).map((s) => s?.scroll.idleFrameMs ?? NaN).filter((n) => Number.isFinite(n) && n > 0);
    const refIdleFrameMs = idleRefs.length > 0 ? Math.min(...idleRefs) : NaN;
    const verdict = (s: SurfaceResult | undefined) => ({
      firstPaint:
        s !== undefined &&
        s.firstPaintMs < THRESHOLDS.firstPaintMs &&
        s.firstPaintMs < THRESHOLDS.firstPaintCeilingMs,
      // rAF intervals snap to the display's refresh, so judge dropped frames
      // against the measured idle frame rather than a fixed 16 ms: the median
      // must be one refresh and the p95 under one and a half.
      scrollNoDroppedFrames:
        s !== undefined &&
        s.scroll.median <= refIdleFrameMs * 1.05 &&
        s.scroll.p95 <= refIdleFrameMs * 1.5,
      ...(s?.keystroke
        ? {
            medianKeystroke: s.keystroke.median < THRESHOLDS.medianKeystrokeMs,
            p95Keystroke: s.keystroke.p95 < THRESHOLDS.p95KeystrokeMs,
          }
        : {}),
    });
    const report = {
      generatedAt: new Date().toISOString(),
      // Sizes only: never the document's content or path.
      docChars: doc.length,
      viewport: VIEWPORT,
      cpuThrottle: CPU_THROTTLE,
      scrollSteps: SCROLL_STEPS,
      typedChars: TYPED_TEXT.length,
      thresholds: THRESHOLDS,
      refIdleFrameMs,
      pendingAtFirstKeystroke,
      // An experiment run says so: the CSS applies to every surface, baseline included.
      extraCss: process.env.DM_EDITOR_PERF_CSS ?? null,
      surfaces,
      pass: { "pm-view": verdict(surfaces["pm-view"]), "pm-edit": verdict(surfaces["pm-edit"]) },
    };
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`[editor-perf] report → ${REPORT_PATH}\n${JSON.stringify({ docChars: report.docChars, surfaces, pass: report.pass })}`);
  });
});
