import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";

// #1460 U4 (margins, chips, focused anchor, hydration; first written as an
// adversarial-verify repro), in a real browser: badges and in-place chips over the ONE
// mounted PM view, in View and after a switch to Edit, beside their anchors —
// through per-block hydration, a full hydration, a phone resize, an edit that
// moves blocks, and a scroll. Idle hydration is frozen (requestIdleCallback
// never calls back) so pending blocks stay pending until something asks.

const HARNESS_MODULE = fileURLToPath(new URL("./harness/pm-view-margins.tsx", import.meta.url));

const FILLER = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor";
function blocks(): string[] {
  const out: string[] = [];
  for (let i = 0; i < 300; i++) {
    if (i % 25 === 0) out.push(`## Section ${i}`);
    else if (i % 17 === 0) out.push(`- item ${i} one ${FILLER}\n- item ${i} two\n- item ${i} three`);
    else out.push(`Paragraph ${i} ${FILLER} ${FILLER}.`);
  }
  // Unique quotes at the START of their blocks' text.
  out[5] = `Tokalpha begins paragraph five. ${FILLER}`;
  out[60] = `Tokbravo begins paragraph sixty. ${FILLER}`;
  out[180] = `Tokcharlie begins paragraph one-eighty. ${FILLER}`;
  out[260] = `Tokdelta begins paragraph two-sixty. ${FILLER}`;
  return out;
}
const MARKS = [
  { id: "m-a", block: 5, quote: "Tokalpha" },
  { id: "m-b", block: 60, quote: "Tokbravo" },
  { id: "m-c", block: 180, quote: "Tokcharlie" },
  { id: "m-d", block: 260, quote: "Tokdelta" },
];

async function mount(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { requestIdleCallback: unknown }).requestIdleCallback = () => 0;
    (window as unknown as { cancelIdleCallback: unknown }).cancelIdleCallback = () => {};
  });
  await page.goto("/?mount=none");
  await page.evaluate(
    async ({ path, blocks, marks }) => {
      const m = (await import(/* @vite-ignore */ `/@fs${path}`)) as {
        buildDoc(b: string[], k: unknown): string;
        mount(doc: string): void;
      };
      m.mount(m.buildDoc(blocks, marks));
    },
    { path: HARNESS_MODULE, blocks: blocks(), marks: MARKS }
  );
  await expect(page.locator(".ProseMirror")).toBeVisible();
  await settle(page);
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50))))
  );
}

interface Measure {
  id: string;
  quote: string;
  anchorTop: number | null;
  blockTop: number | null;
  blockBottom: number | null;
  pending: boolean;
  badgeTop: number | null;
  chipTop: number | null;
}

async function measure(page: Page): Promise<Measure[]> {
  return page.evaluate((marks) => {
    const root = document.querySelector(".ProseMirror")!;
    const out: Measure[] = [];
    for (const m of marks) {
      let anchorTop: number | null = null;
      let blockTop: number | null = null;
      let blockBottom: number | null = null;
      let pending = false;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const at = (n.textContent ?? "").indexOf(m.quote);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + m.quote.length);
        anchorTop = range.getBoundingClientRect().top;
        let block: Element | null = n.parentElement;
        while (block !== null && block.parentElement !== root) block = block.parentElement;
        if (block !== null) {
          const r = block.getBoundingClientRect();
          blockTop = r.top;
          blockBottom = r.bottom;
          pending = block.hasAttribute("data-pending-block");
        }
        break;
      }
      const badge = document.querySelector(`[data-dm-marker-id="body-${m.id}"]`);
      const chip = document.querySelector(`[data-dm-margin-chip="${m.id}"]`);
      out.push({
        id: m.id,
        quote: m.quote,
        anchorTop,
        blockTop,
        blockBottom,
        pending,
        badgeTop: badge === null ? null : badge.getBoundingClientRect().top,
        chipTop: chip === null ? null : chip.getBoundingClientRect().top,
      });
    }
    return out;
  }, MARKS);
}

/** Every marker has a badge and a chip beside its anchor's line (within `tol` px). */
function expectBeside(ms: Measure[], label: string, tol = 8): void {
  for (const m of ms) {
    expect(m.anchorTop, `${label}: ${m.id} anchor found`).not.toBeNull();
    expect(m.badgeTop, `${label}: ${m.id} badge drawn`).not.toBeNull();
    expect(m.chipTop, `${label}: ${m.id} chip drawn`).not.toBeNull();
    if (m.pending) {
      // A pending block is placed at its own box.
      expect(m.badgeTop!, `${label}: ${m.id} badge within its pending block`).toBeGreaterThanOrEqual(m.blockTop! - tol);
      expect(m.badgeTop!, `${label}: ${m.id} badge within its pending block`).toBeLessThanOrEqual(m.blockBottom!);
    } else {
      expect(Math.abs(m.badgeTop! - m.anchorTop!), `${label}: ${m.id} badge beside its anchor`).toBeLessThan(tol);
      expect(Math.abs(m.chipTop! - m.anchorTop!), `${label}: ${m.id} chip beside its anchor`).toBeLessThan(tol);
    }
  }
}

async function pendingCount(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelectorAll(".ProseMirror > [data-pending-block]").length);
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 375, height: 812 },
]) {
  test(`a marker in a still-pending block keeps its badge and chip after another block hydrates (${viewport.width})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await mount(page);
    const initial = await measure(page);
    expect(initial.find((m) => m.id === "m-c")!.pending, "block 180 starts pending").toBe(true);
    expect(initial.find((m) => m.id === "m-d")!.pending, "block 260 starts pending").toBe(true);
    expectBeside(initial, "initial");

    // The focused cue on a marker in a pending block projects that block only.
    const before = await pendingCount(page);
    await page.evaluate(() => (window as unknown as { __v: { focus(id: string): void } }).__v.focus("m-c"));
    await settle(page);
    // Diagnostic: the live doc vs the baseline's block map after one hydration.
    const shape = await page.evaluate(() => {
      const v = (window as unknown as {
        __v: {
          editor(): { state: { doc: { childCount: number; lastChild: { type: { name: string } } } } };
          handle(): { getParse(): { blocks: unknown[]; doc: { childCount: number } } };
        };
      }).__v;
      const doc = v.editor().state.doc;
      const parse = v.handle().getParse();
      return { live: doc.childCount, last: doc.lastChild.type.name, blocks: parse.blocks.length, parseDoc: parse.doc.childCount };
    });
    test.info().annotations.push({ type: "shape-after-focus", description: JSON.stringify(shape) });
    const afterFocus = await measure(page);
    expect(afterFocus.find((m) => m.id === "m-c")!.pending, "focused block projected").toBe(false);
    expect(afterFocus.find((m) => m.id === "m-d")!.pending, "other pending block untouched").toBe(true);
    expect(await pendingCount(page)).toBe(before - 1);
    await expect(page.locator(".dm-anchor-focused")).toHaveText("Tokcharlie");
    expectBeside(afterFocus, "after focus");

  });

  test(`margins follow their anchors through a full hydration, resize, mode switch, edit and scroll (${viewport.width})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await mount(page);
    expectBeside(await measure(page), "initial");
    // A full hydration (print) changes block heights everywhere.
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    await settle(page);
    expect(await pendingCount(page)).toBe(0);
    expectBeside(await measure(page), "after hydrateAll");

    // Resize.
    await page.setViewportSize({ width: viewport.width === 1280 ? 900 : 320, height: viewport.height });
    await settle(page);
    expectBeside(await measure(page), "after resize");

    // Mode switch, in place.
    await page.evaluate(() => (window as unknown as { __v: { setMode(m: string): void } }).__v.setMode("edit"));
    await settle(page);
    expectBeside(await measure(page), "after switch to edit");

    // An edit that moves every block.
    await page.evaluate(() => {
      const e = (window as unknown as { __v: { editor(): { commands: { insertContentAt(p: number, c: string): void } } } }).__v.editor();
      e.commands.insertContentAt(0, "<p>Inserted one</p><p>Inserted two</p><p>Inserted three</p>");
    });
    await settle(page);
    expectBeside(await measure(page), "after an edit that moves blocks");

    // Back to View, then scroll.
    await page.evaluate(() => (window as unknown as { __v: { setMode(m: string): void } }).__v.setMode("view"));
    await settle(page);
    expectBeside(await measure(page), "after switch back to view");
    await page.evaluate(() => window.scrollBy(0, 3000));
    await settle(page);
    expectBeside(await measure(page), "after scroll");
  });
}

test.describe("a drag from a projected block into a still-pending one (View)", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"], viewport: { width: 1280, height: 900 } });

  /** Client point just past the `n`th word of top-level block `index`'s first text node, and those words. */
  async function wordsEnd(page: Page, index: number, n: number): Promise<{ x: number; y: number; words: string }> {
    return page.evaluate(
      ({ index, n }) => {
        const block = document.querySelector(".ProseMirror")!.children[index] as HTMLElement;
        const text = document.createTreeWalker(block, NodeFilter.SHOW_TEXT).nextNode() as Text;
        const words = (text.textContent ?? "").split(" ");
        const end = words.slice(0, n).join(" ").length;
        const r = document.createRange();
        r.setStart(text, end - 1);
        r.setEnd(text, end);
        const b = r.getBoundingClientRect();
        return { x: b.right - 1, y: b.top + b.height / 2, words: words.slice(0, n).join(" ") };
      },
      { index, n }
    );
  }

  async function isPending(page: Page, index: number): Promise<boolean> {
    return page.evaluate((i) => document.querySelector(".ProseMirror")!.children[i]!.hasAttribute("data-pending-block"), index);
  }

  test("the press projects the pending block ahead of the drag; the selection and the copy end where the drag ends", async ({
    page,
  }) => {
    await mount(page);
    // The first pending block, and the projected block before it.
    await page.evaluate(() => document.querySelector(".ProseMirror > [data-pending-block]")!.scrollIntoView({ block: "center" }));
    await settle(page);
    const before = await page.evaluate(() => {
      const pending = document.querySelector(".ProseMirror > [data-pending-block]") as HTMLElement;
      const prev = pending.previousElementSibling as HTMLElement;
      const prevText = document.createTreeWalker(prev, NodeFilter.SHOW_TEXT).nextNode() as Text;
      const r1 = document.createRange();
      r1.setStart(prevText, 0);
      r1.setEnd(prevText, 1);
      const a = r1.getBoundingClientRect();
      return {
        index: [...pending.parentElement!.children].indexOf(pending),
        start: { x: a.left + 1, y: a.top + a.height / 2 },
        prevTop: prev.getBoundingClientRect().top,
        prevText: prevText.textContent ?? "",
      };
    });
    expect(await isPending(page, before.index), "the drag's target block starts pending").toBe(true);

    await page.mouse.move(before.start.x, before.start.y);
    await page.mouse.down();
    await settle(page);
    // Projected AHEAD of the drag, by the press — and the press shifted no
    // text above it, so the selection's anchor is where the reader pressed.
    expect(await isPending(page, before.index), "the press projected the block below it").toBe(false);
    const prevTopAfter = await page.evaluate((i) => document.querySelector(".ProseMirror")!.children[i - 1]!.getBoundingClientRect().top, before.index);
    expect(Math.abs(prevTopAfter - before.prevTop), "the pressed block did not move").toBeLessThan(1);
    // Far blocks still wait for their idle slice.
    expect(await pendingCount(page), "progressive projection is kept for far blocks").toBeGreaterThan(0);

    const end = await wordsEnd(page, before.index, 3);
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(selected.startsWith(before.prevText.slice(0, 20)), "the selection starts where the drag started").toBe(true);
    expect(selected.endsWith(end.words), `the native selection ends where the drag ended; got …${selected.slice(-60)} want …${end.words}`).toBe(true);

    await page.keyboard.press("ControlOrMeta+c");
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip.startsWith(before.prevText.slice(0, 20)), "copy starts at the drag start").toBe(true);
    expect(clip.trimEnd().endsWith(end.words), `copy ends where the drag ended; got …${clip.slice(-60)}`).toBe(true);
  });

  test("a scroll during the drag projects ahead of the pointer: the selection ends in a block that was pending at the press", async ({
    page,
  }) => {
    await mount(page);
    await page.evaluate(() => document.querySelector(".ProseMirror > [data-pending-block]")!.scrollIntoView({ block: "center" }));
    await settle(page);
    const pendingAtStart = await page.evaluate(() =>
      [...document.querySelector(".ProseMirror")!.children].flatMap((el, i) => (el.hasAttribute("data-pending-block") ? [i] : []))
    );
    const start = await page.evaluate(() => {
      const prev = document.querySelector(".ProseMirror > [data-pending-block]")!.previousElementSibling as HTMLElement;
      const t = document.createTreeWalker(prev, NodeFilter.SHOW_TEXT).nextNode() as Text;
      const r = document.createRange();
      r.setStart(t, 0);
      r.setEnd(t, 1);
      const a = r.getBoundingClientRect();
      return { x: a.left + 1, y: a.top + a.height / 2 };
    });
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // A drag is under way (in Chromium a wheel before any move ends the
    // press's selection gesture, projected blocks or not).
    await page.mouse.move(start.x + 40, start.y + 30, { steps: 3 });
    await settle(page);
    // Far past the band the press projected (the press point to a viewport below the window).
    await page.mouse.wheel(0, 4000);
    await settle(page);
    // The paragraph nearest the middle of the window now.
    const index = await page.evaluate(() => {
      const kids = [...document.querySelector(".ProseMirror")!.children];
      let best = -1;
      for (let i = 0; i < kids.length; i++) {
        const r = kids[i]!.getBoundingClientRect();
        if (r.top >= innerHeight / 2 && (kids[i]!.textContent ?? "").startsWith("Paragraph")) {
          best = i;
          break;
        }
      }
      return best;
    });
    expect(index, "a paragraph below the middle of the window").toBeGreaterThan(0);
    expect(pendingAtStart.includes(index), "that block was pending at the press").toBe(true);
    expect(await isPending(page, index), "the scroll projected it ahead of the pointer").toBe(false);
    expect(await isPending(page, pendingAtStart[pendingAtStart.length - 1]!), "the last block still waits").toBe(true);

    const end = await wordsEnd(page, index, 3);
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(selected.endsWith(end.words), `got …${selected.slice(-60)} want …${end.words}`).toBe(true);
    await page.keyboard.press("ControlOrMeta+c");
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip.trimEnd().endsWith(end.words), `copy got …${clip.slice(-60)}`).toBe(true);
    // Every block the drag spanned was projected for the copy: no raw list syntax.
    expect(clip).not.toMatch(/^- item/m);
  });

  /** The client point at the start of the `n`th (0-based) word of top-level block `index`, and that word. */
  async function wordStart(page: Page, index: number, n: number): Promise<{ x: number; y: number; word: string }> {
    return page.evaluate(
      ({ index, n }) => {
        const block = document.querySelector(".ProseMirror")!.children[index] as HTMLElement;
        const text = document.createTreeWalker(block, NodeFilter.SHOW_TEXT).nextNode() as Text;
        const words = (text.textContent ?? "").split(" ");
        const at = n === 0 ? 0 : words.slice(0, n).join(" ").length + 1;
        const r = document.createRange();
        r.setStart(text, at);
        r.setEnd(text, at + 1);
        const b = r.getBoundingClientRect();
        return { x: b.left + 1, y: b.top + b.height / 2, word: words[n]! };
      },
      { index, n }
    );
  }

  /** The live selection's anchor and focus, as (top-level block index, text). */
  async function selectionEnds(page: Page): Promise<{ anchorBlock: number; focusBlock: number; text: string }> {
    return page.evaluate(() => {
      const root = document.querySelector(".ProseMirror")!;
      const blockOf = (n: Node | null): number => {
        let el: Node | null = n;
        while (el !== null && el.parentNode !== root) el = el.parentNode;
        return el === null ? -1 : [...root.children].indexOf(el as Element);
      };
      const s = window.getSelection()!;
      return { anchorBlock: blockOf(s.anchorNode), focusBlock: blockOf(s.focusNode), text: s.toString() };
    });
  }

  test("an upward drag projects the pending blocks above the pointer before it reaches them, and keeps its anchor through a scroll", async ({
    page,
  }) => {
    await mount(page);
    // Deep in the pending region: the press block and the blocks above it are all pending.
    await page.evaluate(() => document.querySelector(".ProseMirror")!.children[201]!.scrollIntoView({ block: "center" }));
    await settle(page);
    for (const i of [180, 198, 201]) expect(await isPending(page, i), `block ${i} starts pending`).toBe(true);
    // The pointer arrives over block 201: hovering projects it (and only it),
    // so the press lands on projected text and keeps the browser's gesture.
    const raw = await wordStart(page, 201, 1);
    await page.mouse.move(raw.x, raw.y);
    await settle(page);
    expect(await isPending(page, 201), "hovering projected the block under the pointer").toBe(false);
    expect(await isPending(page, 198), "and nothing above it").toBe(true);
    const press = await wordStart(page, 201, 1);
    const aboveTop = await page.evaluate(() => document.querySelector(".ProseMirror")!.children[198]!.getBoundingClientRect().top);
    await page.mouse.move(press.x, press.y);
    await page.mouse.down();
    await settle(page);
    expect(await isPending(page, 198), "a block above the press point waits for an upward move").toBe(true);
    const aboveTopAfter = await page.evaluate(() => document.querySelector(".ProseMirror")!.children[198]!.getBoundingClientRect().top);
    expect(Math.abs(aboveTopAfter - aboveTop), "the press moved nothing above it").toBeLessThan(1);

    // Upward: the first move projects the blocks above the pointer.
    await page.mouse.move(press.x, press.y - 30, { steps: 4 });
    await settle(page);
    expect(await isPending(page, 198), "the upward move projected the block above").toBe(false);
    let ends = await selectionEnds(page);
    expect(ends.anchorBlock, "the anchor stays in the pressed block").toBe(201);
    expect(ends.text.length, "the drag is selecting").toBeGreaterThan(0);

    // A scroll up during the drag projects ahead of the pointer while a
    // BACKWARD range is live: its anchor must not turn round. The nearest
    // block above that the move left pending is brought into the window.
    const far = await page.evaluate(() => {
      const kids = [...document.querySelector(".ProseMirror")!.children];
      for (let i = 197; i >= 0; i--) {
        if (kids[i]!.hasAttribute("data-pending-block")) return { index: i, top: kids[i]!.getBoundingClientRect().top };
      }
      return null;
    });
    expect(far, "a block above is still pending, past the move's band").not.toBeNull();
    await page.mouse.wheel(0, Math.round(far!.top - 200));
    await settle(page);
    expect(await isPending(page, far!.index), "the scroll projected the block it brought in above the pointer").toBe(false);
    ends = await selectionEnds(page);
    expect(ends.anchorBlock, "the anchor survives the hydration under a live backward range").toBe(201);

    const target = await wordStart(page, far!.index, 3);
    await page.mouse.move(target.x, target.y, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    ends = await selectionEnds(page);
    expect(ends.anchorBlock).toBe(201);
    expect(ends.focusBlock).toBe(far!.index);
    expect(ends.text.startsWith(target.word), `got ${ends.text.slice(0, 40)}… want ${target.word}…`).toBe(true);
    expect(ends.text.trimEnd().endsWith("Paragraph"), `the selection ends where the press was; got …${ends.text.slice(-30)}`).toBe(true);
  });

  test("a press on a block still pending under a pointer that never moved over it selects from where it was pressed", async ({
    page,
  }) => {
    await mount(page);
    await page.mouse.move(400, 450);
    // Bring the pending region under the stationary pointer (no mousemove over it).
    await page.evaluate(() => document.querySelector(".ProseMirror")!.children[201]!.scrollIntoView({ block: "center" }));
    await settle(page);
    const pressed = await page.evaluate(() => {
      const root = document.querySelector(".ProseMirror")!;
      let el: Element | null = document.elementFromPoint(400, 450);
      while (el !== null && el.parentElement !== root) el = el.parentElement;
      return el === null ? -1 : [...root.children].indexOf(el);
    });
    expect(pressed, "a block is under the pointer").toBeGreaterThan(0);
    expect(await isPending(page, pressed), "and it is still pending at the press").toBe(true);
    await page.mouse.down();
    await settle(page);
    expect(await isPending(page, pressed), "the press projected the pressed block").toBe(false);
    let ends = await selectionEnds(page);
    expect(ends.anchorBlock, "the press put a caret in the pressed block").toBe(pressed);
    const target = await wordStart(page, pressed + 2, 2);
    await page.mouse.move(target.x, target.y, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    ends = await selectionEnds(page);
    expect(ends.anchorBlock, "the selection starts in the pressed block").toBe(pressed);
    expect(ends.focusBlock, "and ends where the drag ended").toBe(pressed + 2);
    expect(ends.text.endsWith(" "), `ends before the word the pointer is on; got …${ends.text.slice(-30)}`).toBe(true);
  });

  test("control: the same drag across two projected blocks selects into the second", async ({ page }) => {
    await mount(page);
    await page.evaluate(() => document.querySelector(".ProseMirror > p:nth-of-type(20)")!.scrollIntoView({ block: "center" }));
    await settle(page);
    const g = await page.evaluate(() => {
      const first = document.querySelector(".ProseMirror > p:nth-of-type(20)") as HTMLElement;
      const second = first.nextElementSibling as HTMLElement;
      const t1 = document.createTreeWalker(first, NodeFilter.SHOW_TEXT).nextNode() as Text;
      const t2 = document.createTreeWalker(second, NodeFilter.SHOW_TEXT).nextNode() as Text;
      const words = (t2.textContent ?? "").split(" ");
      const endOffset = words.slice(0, 3).join(" ").length;
      const r1 = document.createRange();
      r1.setStart(t1, 0);
      r1.setEnd(t1, 1);
      const r2 = document.createRange();
      r2.setStart(t2, endOffset - 1);
      r2.setEnd(t2, endOffset);
      const a = r1.getBoundingClientRect();
      const b = r2.getBoundingClientRect();
      return { start: { x: a.left + 1, y: a.top + a.height / 2 }, end: { x: b.right - 1, y: b.top + b.height / 2 }, firstWords: words.slice(0, 3).join(" ") };
    });
    await page.mouse.move(g.start.x, g.start.y);
    await page.mouse.down();
    await page.mouse.move(g.end.x, g.end.y, { steps: 12 });
    await page.mouse.up();
    await settle(page);
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(selected.endsWith(g.firstWords), `got …${selected.slice(-40)}`).toBe(true);
  });
});
