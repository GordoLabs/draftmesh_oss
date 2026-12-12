/**
 * Pure fit core for the responsive document header (issue #759).
 *
 * Spec: `specs/responsive-document-header-design.md` in the DraftMesh Docs
 * workspace, sections 4.1 (measurement), 4.2 (fold ladder), 4.4 (Files
 * states) and 4.5 (pane transitions). No React, no DOM: `useHeaderFit` in
 * `document-view.tsx` gathers the measurement and applies the decision, and
 * the shell's `filesPane` reducer uses the three Files helpers below.
 *
 * Ladder: L0 full header → L1 Files folds to its edge tab (shell-owned, never
 * a header level) → L2 mode selector becomes a menu → L3 state chip becomes an
 * icon → L4 mode moves into `⋯` (terminal). Each decision moves at most one
 * level; unfolding runs in reverse with `HYSTERESIS_PX` of slack, so the
 * ladder converges and never oscillates.
 */

/** Room always reserved for the title line (brief acceptance, not a breakpoint). */
export const TITLE_MIN_PX = 120;
/** Slack required before any unfold (header level or Files re-dock). */
export const HYSTERESIS_PX = 16;
/** The bar's horizontal padding: `pl-4` + `pr-3`. */
export const BAR_PADDING_PX = 28;
/** The bar's `gap-3` between its children. */
export const BAR_GAP_PX = 12;
/** Width of the collapsed Files edge tab (`w-10`). */
export const FILES_EDGE_TAB_PX = 40;

/** Header-owned levels. L1 (the Files step) belongs to the shell and never appears here. */
export type HeaderLevel = 0 | 2 | 3 | 4;

export interface HeaderMeasurement {
  /** `[data-dm-doc-bar].clientWidth`; 0 => hold (jsdom, hidden article, Suspense). */
  clientWidth: number;
  /** The title line's `scrollWidth` (its full content width; it is `truncate`). */
  titleScrollWidth: number;
  /** Back button `offsetWidth`, 0 when absent. */
  backWidth: number;
  /** `[data-dm-mode-indicator].offsetWidth` at the rendered level. */
  modeWidth: number;
  /** `[data-dm-doc-bar-right].offsetWidth` at the rendered level. */
  rightWidth: number;
}

export interface FitContext {
  /** < 2 => L2 and L4 are skipped (the static access pill, #1185: "Can comment" / "Read only"). */
  modeCount: number;
  /** false => L3 is skipped. */
  hasChip: boolean;
  /** Shell: Files is docked and not deferred (T13). */
  filesCanYield: boolean;
  /** A header menu or popover is open => unfolding waits, folding proceeds. */
  popoverOpen: boolean;
  /** Changes when the header's content changes (mode, mode set, chip, Review, Back). */
  contentKey: string;
}

export interface FitState {
  readonly level: HeaderLevel;
  readonly needs: Readonly<Partial<Record<HeaderLevel, number>>>;
  readonly contentKey: string;
}

export type FitAction = "fold" | "unfold" | "probe" | "hold";

export interface FitDecision {
  action: FitAction;
  state: FitState;
  wantFilesFolded: boolean;
}

export interface HeaderFitReport {
  wantFilesFolded: boolean;
  need0: number | null;
  clientWidth: number;
  docOpen: boolean;
}

const EMPTY_NEEDS: Readonly<Partial<Record<HeaderLevel, number>>> = Object.freeze({});

export function initialFitState(contentKey = ""): FitState {
  return { level: 0, needs: EMPTY_NEEDS, contentKey };
}

/**
 * need(L) = padding + gaps + Back + min(TITLE_MIN_PX, title) + mode + right.
 * Back is its own bar child: four children (three gaps) with it, three without.
 */
export function headerNeed(m: HeaderMeasurement): number {
  const gaps = m.backWidth > 0 ? 3 : 2;
  return (
    BAR_PADDING_PX +
    BAR_GAP_PX * gaps +
    m.backWidth +
    Math.min(TITLE_MIN_PX, m.titleScrollWidth) +
    m.modeWidth +
    m.rightWidth
  );
}

/** The header levels this content can take, ascending. Always contains 0. */
export function applicableLevels(
  ctx: Pick<FitContext, "modeCount" | "hasChip">,
): readonly HeaderLevel[] {
  const levels: HeaderLevel[] = [0];
  if (ctx.modeCount >= 2) levels.push(2);
  if (ctx.hasChip) levels.push(3);
  if (ctx.modeCount >= 2) levels.push(4);
  return levels;
}

/**
 * One layout pass of the fold ladder. Returns the SAME state object when
 * nothing changed (level unchanged and the current need within 1px of the
 * recorded one), so the caller can skip setState.
 */
export function decideFit(state: FitState, m: HeaderMeasurement, ctx: FitContext): FitDecision {
  if (m.clientWidth <= 0) return { action: "hold", state, wantFilesFolded: false };

  const keyChanged = ctx.contentKey !== state.contentKey;
  const baseNeeds = keyChanged ? EMPTY_NEEDS : state.needs;
  const level = state.level;
  const need = headerNeed(m);
  const stored = baseNeeds[level];
  const needKept = stored !== undefined && Math.abs(stored - need) <= 1;

  // The state with this pass's need recorded at the current level.
  const recorded: FitState =
    !keyChanged && needKept
      ? state
      : {
          level,
          needs: needKept ? baseNeeds : { ...baseNeeds, [level]: need },
          contentKey: ctx.contentKey,
        };

  const hold = (): FitDecision => ({ action: "hold", state: recorded, wantFilesFolded: false });
  const moveTo = (action: FitAction, to: HeaderLevel): FitDecision => ({
    action,
    state: { level: to, needs: recorded.needs, contentKey: recorded.contentKey },
    wantFilesFolded: false,
  });

  const levels = applicableLevels(ctx);
  const fits = m.clientWidth >= need;

  if (!fits) {
    if (ctx.filesCanYield) {
      // Ask the shell for L1 (Files → edge tab) before compacting the header —
      // at ANY level, not just L0. A header compacted while Files was deferred
      // (T13) is otherwise stuck: at the terminal level there is nothing left
      // to fold, so without this the hold never asks for Files and the header
      // overlaps the inspector for good.
      return { action: "fold", state: recorded, wantFilesFolded: true };
    }
    const next = levels.find((l) => l > level);
    if (next === undefined) return hold(); // L4 (or the last applicable level) is terminal.
    return moveTo("fold", next);
  }

  if (level > 0 && ctx.filesCanYield) {
    // Out of order: Files is docked while the header is compacted (e.g. a T13
    // deferral ended). Go straight back to L0; the next pass asks for Files.
    return ctx.popoverOpen ? hold() : moveTo("unfold", 0);
  }

  let prev: HeaderLevel | undefined;
  for (const l of levels) if (l < level) prev = l;
  if (prev === undefined || ctx.popoverOpen) return hold();

  const prevNeed = recorded.needs[prev];
  if (prevNeed === undefined) return moveTo("probe", prev);
  if (m.clientWidth >= prevNeed + HYSTERESIS_PX) return moveTo("unfold", prev);
  return hold();
}

function measured(report: HeaderFitReport | null): report is HeaderFitReport & { need0: number } {
  return report !== null && report.docOpen && report.clientWidth > 0 && report.need0 !== null;
}

/**
 * T3 / T6 / overlay re-dock: an auto-collapsed Files pane docks again only when
 * L0 still fits with hysteresis after giving back `filesWidth − edge tab`. The
 * report is measured while Files is the 40px edge tab.
 */
export function filesAutoRedockFits(report: HeaderFitReport | null, filesWidth: number): boolean {
  if (!measured(report)) return false;
  return report.clientWidth - (filesWidth - FILES_EDGE_TAB_PX) >= report.need0 + HYSTERESIS_PX;
}

/**
 * T8 / T11: an explicit open docks when L0 fits beside the docked pane (no
 * hysteresis), else it overlays. With nothing measured it docks.
 */
export function filesExplicitOpenDocks(report: HeaderFitReport | null, filesWidth: number): boolean {
  if (!measured(report)) return true;
  return report.clientWidth - (filesWidth - FILES_EDGE_TAB_PX) >= report.need0;
}

/**
 * T12: the separator's maximum while docked, so a drag can never push the
 * header out of L0. Never forces a shrink below the current width; falls back
 * to `hardMax` when nothing is measured. The report is measured while docked.
 */
export function filesPaneDynamicMax(
  report: HeaderFitReport | null,
  currentWidth: number,
  hardMax: number,
): number {
  if (!measured(report)) return hardMax;
  return Math.min(
    hardMax,
    Math.max(currentWidth, currentWidth + report.clientWidth - report.need0),
  );
}
