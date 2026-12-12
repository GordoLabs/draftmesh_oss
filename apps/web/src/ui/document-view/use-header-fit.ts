import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  decideFit,
  initialFitState,
  type FitState,
  type HeaderFitReport,
  type HeaderLevel,
  type HeaderMeasurement,
} from "../pane-fit";

/** An open header menu or popover defers every unfold (4.3). The rail toggles
 *  report the RAIL, not a popover, so they never count. */
const OPEN_HEADER_POPOVER_SELECTOR =
  '[aria-expanded="true"]:not([data-dm-comments-toggle]):not([data-dm-inspector-toggle])';

/** A prose block — a CM6 line/widget, or a top-level PM node. */
const PROSE_BLOCK_SELECTOR = ".cm-content > *, .ProseMirror > *";

interface ProseAnchor {
  el: Element;
  /** The block's top relative to the scroll region's top, before the fold. */
  offset: number;
}

/** The first prose block visible below the sticky bar (section 5: the doc
 *  scroll anchor survives a fold). Null at the top of the document — there is
 *  nothing to preserve — and on zero-geometry hosts. */
function captureProseAnchor(
  region: HTMLElement | null,
  prose: HTMLElement | null,
  bar: HTMLElement | null
): ProseAnchor | null {
  if (region === null || prose === null || region.scrollTop <= 0) return null;
  const regionTop = region.getBoundingClientRect().top;
  const visibleTop = regionTop + (bar?.offsetHeight ?? 0);
  for (const el of Array.from(prose.querySelectorAll(PROSE_BLOCK_SELECTOR))) {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.bottom > visibleTop) return { el, offset: r.top - regionTop };
  }
  return null;
}

function restoreProseAnchor(region: HTMLElement | null, anchor: ProseAnchor): void {
  if (region === null || !anchor.el.isConnected) return;
  const now = anchor.el.getBoundingClientRect().top - region.getBoundingClientRect().top;
  const delta = now - anchor.offset;
  if (Math.abs(delta) >= 1) region.scrollTop += delta;
}

function headerReportDiffers(prev: HeaderFitReport | null, next: HeaderFitReport): boolean {
  if (prev === null) return true;
  if (prev.wantFilesFolded !== next.wantFilesFolded || prev.docOpen !== next.docOpen) return true;
  if ((prev.need0 === null) !== (next.need0 === null)) return true;
  if (prev.need0 !== null && next.need0 !== null && Math.abs(prev.need0 - next.need0) >= 1) return true;
  return Math.abs(prev.clientWidth - next.clientWidth) >= 1;
}

interface HeaderFitInputs {
  /** `ws` + `path` of the loaded document, null otherwise (T14 resets on change). */
  docKey: string | null;
  modeCount: number;
  contentKey: string;
  filesCanYield: boolean;
  overflowOpen: boolean;
  onHeaderFit: ((report: HeaderFitReport) => void) | undefined;
  measure: ((level: HeaderLevel) => HeaderMeasurement) | undefined;
  docRegionRef: { readonly current: HTMLDivElement | null };
  proseContainerRef: { readonly current: HTMLDivElement | null };
  /** Snapshot whatever floating UI a fold's reflow would strand (the composer,
   *  ReadSelectionMenu); returns the re-anchor to run after the commit. */
  captureFloating: () => (() => void) | null;
}

interface HeaderFitHandle {
  level: HeaderLevel;
  modeMenuOpen: boolean;
  setModeMenuOpen: (open: boolean) => void;
  barRef: { current: HTMLDivElement | null };
  titleRef: { current: HTMLParagraphElement | null };
  /** #883: the whole Back / trail / Forward cluster, measured as one. */
  backRef: { current: HTMLElement | null };
  modeRef: { current: HTMLDivElement | null };
  rightRef: { current: HTMLDivElement | null };
  modeTriggerRef: { current: HTMLButtonElement | null };
}

/**
 * The fold ladder's React half (spec 4.1). Evaluates after EVERY commit (a
 * layout effect with no dependency list — after the shell folds Files in the
 * same layout phase, the follow-up L2–L4 step must not wait for an observer),
 * and from a ResizeObserver on the bar, the mode container and the right
 * cluster for window/content resizes, whose level change lands inside
 * `flushSync` so it never paints a frame late. Three guards stop a loop:
 * `decideFit` returns the SAME state object when nothing changed (no setState),
 * the report is deduped against the last one sent, and the callback is read
 * through a ref.
 *
 * Geometry only — `clientWidth`/`offsetWidth`/`scrollWidth` — never
 * `entry.contentRect` and never `bar.scrollWidth`. A zero-width bar (jsdom, the
 * hidden article under the combine view, Suspense) holds: no decision, no
 * report.
 */
export function useHeaderFit(inputs: HeaderFitInputs): HeaderFitHandle {
  const [fit, setFit] = useState<FitState>(() => initialFitState());
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const fitRef = useRef<FitState>(fit);
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  const modeMenuOpenRef = useRef(modeMenuOpen);
  modeMenuOpenRef.current = modeMenuOpen;

  const barRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLParagraphElement | null>(null);
  const backRef = useRef<HTMLElement | null>(null);
  const modeRef = useRef<HTMLDivElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const modeTriggerRef = useRef<HTMLButtonElement | null>(null);

  const lastReportRef = useRef<HeaderFitReport | null>(null);
  const docKeyRef = useRef<string | null | undefined>(undefined);
  const renderedLevelRef = useRef<HeaderLevel>(fit.level);
  /** Captured in the pass that DECIDES a fold; applied in the pass after it. */
  const afterReflowRef = useRef<{ anchor: ProseAnchor | null; floating: (() => void) | null } | null>(
    null
  );
  const focusIntentRef = useRef<{ inMode: boolean } | null>(null);
  /** True while `⋯` holds focus because a fold put it there — the only focus
   *  move an unfold reverses. */
  const overflowFocusedByFoldRef = useRef(false);
  const roRef = useRef<ResizeObserver | null>(null);
  const observedRef = useRef<ReadonlyArray<Element | null>>([]);

  function evaluate(source: "commit" | "observer"): void {
    const inp = inputsRef.current;
    const bar = barRef.current;
    if (bar === null) return;
    const prev = fitRef.current;
    // A level change is already in flight; its own commit re-evaluates.
    if (prev.level !== renderedLevelRef.current) return;
    const m: HeaderMeasurement =
      inp.measure !== undefined
        ? inp.measure(prev.level)
        : {
            clientWidth: bar.clientWidth,
            titleScrollWidth: titleRef.current?.scrollWidth ?? 0,
            backWidth: backRef.current?.offsetWidth ?? 0,
            modeWidth: modeRef.current?.offsetWidth ?? 0,
            rightWidth: rightRef.current?.offsetWidth ?? 0,
          };
    if (!(m.clientWidth > 0)) return;
    const decision = decideFit(prev, m, {
      modeCount: inp.modeCount,
      hasChip: bar.querySelector("[data-dm-signoff-chip]") !== null,
      filesCanYield: inp.filesCanYield,
      popoverOpen:
        inp.overflowOpen ||
        modeMenuOpenRef.current ||
        bar.querySelector(OPEN_HEADER_POPOVER_SELECTOR) !== null,
      contentKey: inp.contentKey,
    });
    const next = decision.state;
    const levelChanges = next.level !== prev.level;
    const filesFoldStarts =
      decision.wantFilesFolded && lastReportRef.current?.wantFilesFolded !== true;

    if ((levelChanges || filesFoldStarts) && afterReflowRef.current === null) {
      afterReflowRef.current = {
        // A user-initiated resize (the observer path) keeps no scroll anchor:
        // the reader is the one moving the page.
        anchor:
          source === "commit"
            ? captureProseAnchor(inp.docRegionRef.current, inp.proseContainerRef.current, bar)
            : null,
        floating: inp.captureFloating(),
      };
    }
    if (levelChanges) {
      const active = typeof document === "undefined" ? null : document.activeElement;
      focusIntentRef.current = {
        inMode: active !== null && modeRef.current?.contains(active) === true,
      };
    }
    // L2→L4 (or any fold past the menu): an open mode menu closes.
    const closeMenu = levelChanges && next.level === 4 && modeMenuOpenRef.current;

    const report: HeaderFitReport = {
      wantFilesFolded: decision.wantFilesFolded,
      need0: next.needs[0] ?? null,
      clientWidth: m.clientWidth,
      docOpen: true,
    };
    const sendReport = headerReportDiffers(lastReportRef.current, report);
    if (sendReport) lastReportRef.current = report;

    const stateChanges = next !== prev;
    if (stateChanges) fitRef.current = next;
    const apply = (): void => {
      if (stateChanges) setFit(next);
      if (closeMenu) setModeMenuOpen(false);
      if (sendReport) inp.onHeaderFit?.(report);
    };
    if (!stateChanges && !closeMenu && !sendReport) return;
    if (source === "observer") flushSync(apply);
    else apply();
  }
  const evaluateRef = useRef(evaluate);
  evaluateRef.current = evaluate;

  // One observer for the component's life; the every-commit pass below
  // (re)points it whenever one of the three measured elements changes.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => evaluateRef.current("observer"));
    roRef.current = ro;
    return () => {
      ro.disconnect();
      roRef.current = null;
      observedRef.current = [];
    };
  }, []);

  // Unmount: the shell learns no document header is on screen.
  useLayoutEffect(
    () => () => {
      lastReportRef.current = null;
      inputsRef.current.onHeaderFit?.({
        wantFilesFolded: false,
        need0: null,
        clientWidth: 0,
        docOpen: false,
      });
    },
    []
  );

  // Every commit, by design (4.1): NO dependency list.
  useLayoutEffect(() => {
    const inp = inputsRef.current;

    // T14: a different document starts at L0 with nothing recorded, then folds
    // down one level per pass, recording each need on the way.
    if (docKeyRef.current !== inp.docKey) {
      const first = docKeyRef.current === undefined;
      docKeyRef.current = inp.docKey;
      if (!first) {
        lastReportRef.current = null;
        afterReflowRef.current = null;
        focusIntentRef.current = null;
        overflowFocusedByFoldRef.current = false;
        const reset = initialFitState();
        fitRef.current = reset;
        renderedLevelRef.current = fit.level;
        setFit(reset);
        if (modeMenuOpenRef.current) setModeMenuOpen(false);
        return;
      }
    }

    const bar = barRef.current;
    const rendered = fit.level;
    const from = renderedLevelRef.current;
    renderedLevelRef.current = rendered;

    // Focus (4.3): a fold that removes the focused control moves focus to the
    // control that now holds the mode; an unfold reverses only what a fold did.
    if (rendered !== from && bar !== null) {
      const intent = focusIntentRef.current;
      focusIntentRef.current = null;
      const overflowTrigger = bar.querySelector<HTMLElement>("[data-dm-overflow-trigger]");
      const activeSegment = (): HTMLElement | null =>
        modeRef.current?.querySelector<HTMLElement>('[role="group"] [aria-pressed="true"]') ?? null;
      if (rendered > from) {
        if (intent?.inMode === true) {
          if (rendered === 4) {
            overflowTrigger?.focus();
            overflowFocusedByFoldRef.current = overflowTrigger !== null;
          } else {
            modeTriggerRef.current?.focus();
          }
        }
      } else if (from === 4 && overflowFocusedByFoldRef.current) {
        overflowFocusedByFoldRef.current = false;
        if (overflowTrigger !== null && document.activeElement === overflowTrigger) {
          (rendered === 0 ? activeSegment() : modeTriggerRef.current)?.focus();
        }
      } else if (rendered === 0 && intent?.inMode === true) {
        activeSegment()?.focus();
      }
    }

    // Section 5 / site 22: the fold decided last pass has now reflowed the
    // prose — put the scroll anchor and the floating UI back.
    const after = afterReflowRef.current;
    if (after !== null) {
      afterReflowRef.current = null;
      if (after.anchor !== null) restoreProseAnchor(inp.docRegionRef.current, after.anchor);
      after.floating?.();
    }

    const ro = roRef.current;
    if (ro !== null) {
      const els = [bar, modeRef.current, rightRef.current];
      if (els.some((el, i) => el !== observedRef.current[i])) {
        ro.disconnect();
        for (const el of els) if (el !== null) ro.observe(el);
        observedRef.current = els;
      }
    }

    evaluate("commit");
  });

  return {
    level: fit.level,
    modeMenuOpen,
    setModeMenuOpen,
    barRef,
    titleRef,
    backRef,
    modeRef,
    rightRef,
    modeTriggerRef,
  };
}
