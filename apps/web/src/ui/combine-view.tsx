// Compare-and-combine view for the DISK conflict (storage#281).
//
// The sync conflict (two machines) has had a side-by-side since #233. The disk
// conflict — an agent or another editor writing the file underneath an open
// buffer, answered by a 412 on the next autosave — had none: "Save my version"
// replaced the other writer's lines with no diff and no list of what was about
// to be lost. This view is that diff.
//
// It is PURE OVER ITS PROPS: base / ours / theirs are the three texts
// DocumentView already holds (the loaded content, the live buffer, the bytes
// now on disk). No network, no store, no daemon route — the host applies the
// result through the same docSaveStore.save() call Save my version makes.
//
// Everything on screen comes from two places:
//   - ./three-way-regions.ts — the ordered regions and
//     the reassembly (one engine, every surface: its conflict regions are
//     provably identical to the sync payload's).
//   - conflict-panel.tsx — ConflictPanelShell / CleanRegionView /
//     ConflictDiffView / ConflictRegionView, reused as-is so the two conflict
//     surfaces cannot drift apart.
//
// Vocabulary (spec §0.4): "combine", NEVER "merge". The conflict panel's DOM
// invariant bans merge alongside commit / branch / sha and this view inherits
// it. No versionIds, no conflict ids in text, no markers, no timestamps.
//
// NO TIMESTAMPS, deliberately (spec §2): the buffer is unsaved so it has no
// time, and the disk side's last captured version can predate the bytes on
// disk — "changed 2:41 PM by Sasha" would be a fabricated fact. Both
// *ModifiedAt props are passed as undefined everywhere, which is exactly the
// case ConflictDiffView already renders nothing for.
//
// ONE DEVIATION FROM "render every one-sided card through ConflictDiffView":
// a one-sided region with no base TEXT is a pure insertion, and
// ConflictDiffView would then see an empty column and print its
// "Deleted in this version" placeholder over it — a wrong statement about a
// side that deleted nothing. Insertions therefore render as a plain text block
// ("Added"), which is also all there is to show: an insertion has no before.
// A one-sided DELETION keeps the diff view, where the placeholder is true.
// Issue #468 widened the same rule to an APPEND (the base kept whole, text
// added after it — `appendedTail`), and hides `same` regions that are only
// blank lines rather than drawing an empty "Unchanged" box.

import type { JSX } from "react";
import { useCallback, useMemo, useState } from "react";
import type { ConflictRegionWire, ConflictResolutionVerb } from "@draftmesh/contracts";
import type { ThreeWayRegion } from "./three-way-regions";
import {
  assembleThreeWay,
  buildThreeWayRegions,
} from "./three-way-regions";
import {
  CleanRegionView,
  ConflictDiffView,
  ConflictPanelShell,
  ConflictRegionView,
  countLines,
  type ChoiceState,
} from "./conflict-panel";
import {
  CANCEL_BUTTON_CLASSES,
  CANCEL_BUTTON_SM_CLASSES,
  RETRY_BUTTON_CLASSES,
} from "./workspace-screens";
import { LINE_DIFF_MAX_LINES } from "./conflict-diff";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Column labels; they also spell the five verb labels via verbLabel(). */
const OURS_LABEL = "Your edits";
const THEIRS_LABEL = "On disk";

/**
 * The whole-document comparison runs node-diff3's LCS synchronously on the
 * main thread, and its cost follows matching line PAIRS, so a long table- or
 * list-shaped document is quadratic (verify measured ~11 s at 5,000 lines of
 * repetitive markdown). Past this many lines on any side the view says so and
 * offers the way back instead of freezing the tab. Same cap as the per-region
 * line diff (#233) — one number to remember.
 */
export const COMBINE_MAX_LINES = LINE_DIFF_MAX_LINES;

/**
 * Every verb is offered here. Unlike the sync path there is no payload to
 * narrow them: the comparison is built locally and all five are meaningful.
 * Typed as the wire union (structurally the engine's ResolutionVerb).
 */
const COMBINE_VERBS: ConflictResolutionVerb[] = [
  "take_ours",
  "take_theirs",
  "take_both_ours_first",
  "take_both_theirs_first",
  "custom",
];

const CONSEQUENCE_TAIL =
  "The combined version replaces your edits in the editor and is saved to disk.";

const REGION_PRE_CLASSES =
  "dm-scroll max-h-96 overflow-y-auto whitespace-pre-wrap text-sm font-mono rounded px-3 py-2 border border-zinc-200 bg-white text-zinc-700";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** A choice counts only when it has a verb, and non-blank text when custom. */
function isChoiceComplete(choice: ChoiceState | undefined): boolean {
  if (choice == null) return false;
  if (choice.verb === "custom") return choice.customText.trim().length > 0;
  return true;
}

/** The conflict regions, in document order. */
function conflictRegionsOf(regions: readonly ThreeWayRegion[]) {
  return regions.filter(
    (r): r is Extract<ThreeWayRegion, { kind: "conflict" }> => r.kind === "conflict"
  );
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function capitalize(s: string): string {
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
}

/** Plain-language subject per verb, in the combine view's vocabulary. */
function combineSubject(verb: ConflictResolutionVerb): string {
  switch (verb) {
    case "take_ours":
      return "your edits";
    case "take_theirs":
      return "what's on disk";
    case "take_both_ours_first":
    case "take_both_theirs_first":
      return "both versions";
    case "custom":
      return "your custom text";
  }
}

/** Canonical clause order, so the sentence reads the same way every time. */
const CONSEQUENCE_VERB_ORDER: ConflictResolutionVerb[] = [
  "take_ours",
  "take_theirs",
  "take_both_ours_first",
  "custom",
];

/**
 * Say what Apply will do, computed from the ACTUAL choices over the ACTUAL
 * regions (the storage#75 rule: the choices described are the choices applied).
 * Pure and exported for unit testing.
 *
 * It must never claim anything is kept in history — the unsaved buffer was
 * never a version — and it must never say "merge".
 */
export function describeCombineConsequence(
  choices: ReadonlyMap<string, ChoiceState>,
  regions: readonly ThreeWayRegion[]
): string {
  const conflicts = conflictRegionsOf(regions);
  // A one-sided change: kept automatically, no decision to make.
  const oneSided = regions.filter(
    (r) => r.kind === "ours" || r.kind === "theirs" || r.kind === "both"
  ).length;
  const fromDisk = regions.filter((r) => r.kind === "theirs" || r.kind === "both").length;

  if (conflicts.length === 0) {
    const head =
      fromDisk === 0
        ? "Your edits and what's on disk are combined."
        : `Your edits and ${fromDisk} ${plural(fromDisk, "change", "changes")} from disk are combined.`;
    return `${head} ${CONSEQUENCE_TAIL}`;
  }

  // Both keep-both verbs collapse into one count — the reader is being told
  // how many passages keep both sides, not in which order.
  const counts = new Map<ConflictResolutionVerb, number>();
  for (const region of conflicts) {
    const choice = choices.get(region.id);
    if (choice == null) continue;
    const key: ConflictResolutionVerb =
      choice.verb === "take_both_theirs_first" ? "take_both_ours_first" : choice.verb;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const clauses: string[] = [];
  for (const verb of CONSEQUENCE_VERB_ORDER) {
    const n = counts.get(verb);
    if (n == null || n === 0) continue;
    const subject = combineSubject(verb);
    clauses.push(
      clauses.length === 0
        ? `${subject} will be used for ${n} ${plural(n, "passage", "passages")}`
        : `${subject} for ${n}`
    );
  }

  if (clauses.length === 0) {
    // Nothing decided yet — describe only what is already settled.
    if (oneSided === 0) return CONSEQUENCE_TAIL;
    return `${capitalize(
      `${oneSided} ${plural(oneSided, "change", "changes")} ${plural(oneSided, "is", "are")} kept from both sides.`
    )} ${CONSEQUENCE_TAIL}`;
  }

  const joined =
    clauses.length === 1
      ? clauses[0]!
      : `${clauses.slice(0, -1).join(", ")} and ${clauses[clauses.length - 1]!}`;
  const kept =
    oneSided === 0
      ? ""
      : `; ${oneSided} other ${plural(oneSided, "change", "changes")} ${plural(oneSided, "is", "are")} kept from both sides`;
  return `${capitalize(joined)}${kept}. ${CONSEQUENCE_TAIL}`;
}

/** The header's one-line statement of the situation. */
function situationLine(conflictCount: number): string {
  if (conflictCount === 0) {
    return (
      "No overlapping changes. Your edits and the changes on disk can be combined " +
      "as they are — review, then apply."
    );
  }
  return (
    `${conflictCount} ${plural(conflictCount, "passage", "passages")} changed in both places ` +
    `${plural(conflictCount, "needs", "need")} a decision. ` +
    "Changes made in only one place are kept as they are."
  );
}

/**
 * The wire shape ConflictDiffView reads, synthesized for a ONE-SIDED region:
 * the changed side carries the text, the other side carries the base, so the
 * word-level marks land in the changed column and the other reads as
 * unchanged.
 */
function oneSidedWire(
  id: string,
  region: Extract<ThreeWayRegion, { kind: "ours" | "theirs" }>
): ConflictRegionWire {
  return {
    kind: "conflict",
    id,
    base: region.base,
    ours: region.kind === "ours" ? region.text : region.base,
    theirs: region.kind === "ours" ? region.base : region.text,
    ours_label: OURS_LABEL,
    theirs_label: THEIRS_LABEL,
    annotation: null,
  };
}

/**
 * Issue #468: the text a one-sided change APPENDED to its base, or null when
 * the change is anything else. An append keeps the base as an exact prefix and
 * adds something non-blank after it — on the same line (`branch.` →
 * `branch. MAYA-LINE-2.`) or on new lines. A change that edits, removes or
 * only re-spaces any part of the base is not an append and keeps the diff.
 */
export function appendedTail(base: string, text: string): string | null {
  if (base === "" || text.length <= base.length) return null;
  if (!text.startsWith(base)) return null;
  const tail = text.slice(base.length);
  return tail.trim() === "" ? null : tail;
}

// ---------------------------------------------------------------------------
// Region cards
// ---------------------------------------------------------------------------

function CombineCard({
  title,
  children,
}: {
  title: string;
  children: JSX.Element;
}): JSX.Element {
  return (
    <div
      data-dm-combine-card={title}
      className="rounded-lg border border-zinc-200 bg-white px-4 py-3 space-y-2"
    >
      <p className="dm-section-label">{title}</p>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CombineView
// ---------------------------------------------------------------------------

export interface CombineViewProps {
  docPath: string;
  /** The content the buffer was built from. */
  base: string;
  /** The live, unsaved buffer. */
  ours: string;
  /** What is on disk now. */
  theirs: string;
  /** Apply: the host adopts this text and saves it against the latest version. */
  onApply: (combined: string) => void;
  onClose: () => void;
  /** A transient host notice, spoken politely in the header (#1700). */
  notice?: string | null;
}

export function CombineView({
  docPath,
  base,
  ours,
  theirs,
  onApply,
  onClose,
  notice = null,
}: CombineViewProps): JSX.Element {
  const tooLarge =
    countLines(base) > COMBINE_MAX_LINES ||
    countLines(ours) > COMBINE_MAX_LINES ||
    countLines(theirs) > COMBINE_MAX_LINES;

  const { regions, conflictCount } = useMemo(
    () => (tooLarge ? { regions: [], conflictCount: 0 } : buildThreeWayRegions(base, ours, theirs)),
    [base, ours, theirs, tooLarge]
  );

  const [choices, setChoices] = useState<Map<string, ChoiceState>>(() => new Map());
  // Conflict ids are positional (c1, c2, …), so a decision made against one
  // comparison must never be re-keyed onto a different passage of the next.
  // Reset the choices whenever the regions are rebuilt — the "adjust state
  // during render" pattern, so no stale frame is ever painted. The host pins
  // all three inputs while the view is mounted, so today this only guards the
  // component's own contract.
  const [choicesFor, setChoicesFor] = useState(regions);
  if (choicesFor !== regions) {
    setChoicesFor(regions);
    setChoices(new Map());
  }

  const conflicts = useMemo(() => conflictRegionsOf(regions), [regions]);

  const decided = conflicts.filter((r) => isChoiceComplete(choices.get(r.id))).length;
  const allDecided = decided === conflicts.length;

  /**
   * The choices that belong to the regions ON SCREEN, in document order. ONE
   * derived value feeds BOTH the consequence sentence and assembleThreeWay, so
   * what the user is told can never differ from what is applied.
   */
  const currentChoices = useMemo(() => {
    const current = new Map<string, ChoiceState>();
    for (const region of conflicts) {
      const choice = choices.get(region.id);
      if (choice != null) current.set(region.id, choice);
    }
    return current;
  }, [choices, conflicts]);

  const handleChoose = useCallback((id: string, verb: ConflictResolutionVerb) => {
    setChoices((prev) => {
      const next = new Map(prev);
      next.set(id, { verb, customText: prev.get(id)?.customText ?? "" });
      return next;
    });
  }, []);

  const handleCustomText = useCallback((id: string, text: string) => {
    setChoices((prev) => {
      const existing = prev.get(id);
      if (existing == null) return prev;
      const next = new Map(prev);
      next.set(id, { ...existing, customText: text });
      return next;
    });
  }, []);

  /** Bulk: set one verb on every conflict region. Never applies. */
  const handleUseEverywhere = useCallback(
    (verb: ConflictResolutionVerb) => {
      setChoices((prev) => {
        const next = new Map(prev);
        for (const region of conflicts) {
          next.set(region.id, { verb, customText: prev.get(region.id)?.customText ?? "" });
        }
        return next;
      });
    },
    [conflicts]
  );

  const handleApply = useCallback(() => {
    // Re-check the gate at click time: the custom textarea stays editable.
    if (!allDecided) return;
    onApply(assembleThreeWay(regions, currentChoices));
  }, [allDecided, currentChoices, onApply, regions]);

  const header = (
    <div className="space-y-1">
      <h3 className="text-sm font-semibold text-zinc-800 break-all">
        Compare and combine — {docPath}
      </h3>
      <p className="text-xs text-zinc-600">
        {tooLarge ? "This document is too long to compare here." : situationLine(conflictCount)}
      </p>
      {conflictCount > 0 ? (
        <p role="status" aria-live="polite" className="text-xs text-zinc-500">
          {decided} of {conflictCount} decided
        </p>
      ) : null}
      <p role="status" aria-live="polite" data-dm-combine-notice className="text-xs text-zinc-700">
        {notice ?? ""}
      </p>
    </div>
  );

  const footer = tooLarge ? (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" onClick={onClose} className={CANCEL_BUTTON_CLASSES}>
        Cancel
      </button>
    </div>
  ) : (
    <div className="space-y-2">
      {conflictCount > 0 ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => handleUseEverywhere("take_ours")}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Use your edits everywhere
          </button>
          <button
            type="button"
            onClick={() => handleUseEverywhere("take_theirs")}
            className={CANCEL_BUTTON_SM_CLASSES}
          >
            Use what's on disk everywhere
          </button>
        </div>
      ) : null}
      <p data-dm-combine-consequence className="text-sm text-zinc-700">
        {describeCombineConsequence(currentChoices, regions)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!allDecided}
          aria-disabled={!allDecided}
          onClick={handleApply}
          className={
            RETRY_BUTTON_CLASSES + " mt-0" + (!allDecided ? " opacity-50 cursor-not-allowed" : "")
          }
        >
          Apply combined version
        </button>
        <button type="button" onClick={onClose} className={CANCEL_BUTTON_CLASSES}>
          Cancel
        </button>
      </div>
    </div>
  );

  return (
    <div data-dm-combine-view className="flex min-h-0 min-w-0 flex-1">
      <ConflictPanelShell
        label="Compare and combine"
        header={header}
        footer={footer}
        onClose={onClose}
        closeLabel="Close compare"
        wide
      >
        <div className="space-y-3">
          {tooLarge ? (
            <p data-dm-combine-too-large className="text-sm text-zinc-700">
              Comparing line by line stops at {COMBINE_MAX_LINES.toLocaleString()} lines, and one
              of the two versions is longer than that. Use <strong>View latest</strong> to read
              what is on disk, or <strong>Save my version</strong> to keep your edits; nothing
              has been changed.
            </p>
          ) : null}
          {regions.map((region, index) => {
            const key = `r${index}`;
            if (region.kind === "same") {
              // Issue #468: a region that is nothing but blank lines (the
              // single empty line between two edits, or a trailing newline)
              // rendered as an empty grey "Unchanged" box — a card with no
              // content that reads as a rendering fault. Nothing to show, so
              // nothing is shown; reassembly works off `regions`, never the
              // DOM, so the combined text is unaffected.
              if (region.text.trim() === "") return null;
              return (
                <CleanRegionView
                  key={key}
                  region={{ kind: "clean", text: region.text }}
                  label="Unchanged"
                />
              );
            }
            if (region.kind === "both") {
              return (
                <CombineCard key={key} title="Same change on both sides">
                  {/* Plain text only — display-only region text, no innerHTML. */}
                  <pre className={REGION_PRE_CLASSES}>{region.text}</pre>
                </CombineCard>
              );
            }
            if (region.kind === "ours" || region.kind === "theirs") {
              const title = region.kind === "ours" ? "You changed this" : "Changed on disk";
              // A pure insertion has no "before" to diff against, and the diff
              // view would print "Deleted in this version" over the empty
              // column. Show the added text instead (see the file header).
              // The guard is countLines(base), the SAME predicate
              // ConflictDiffView uses for its placeholder — `baseLines === 0`
              // would miss a base span that is one blank line (baseLines 1,
              // text ""), which is exactly the common "agent filled in the
              // blank line" case.
              if (countLines(region.base) === 0) {
                return (
                  <CombineCard key={key} title={title}>
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-zinc-600">
                        Added — {region.kind === "ours" ? OURS_LABEL : THEIRS_LABEL}
                      </p>
                      <pre data-dm-combine-added={region.kind} className={REGION_PRE_CLASSES}>
                        {region.text}
                      </pre>
                    </div>
                  </CombineCard>
                );
              }
              // Issue #468: an APPEND — the side kept every byte of the base and
              // only added after it (`…its branch.` → `…its branch. MAYA-LINE-2.`)
              // — is an addition, not a rewrite. The word diff rendered it as the
              // whole line struck and re-inserted with the tail marked, which is
              // noise for what the side actually did. Show the base as quiet
              // context and the tail as the added text.
              const appended = appendedTail(region.base, region.text);
              if (appended !== null) {
                return (
                  <CombineCard key={key} title={title}>
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-zinc-600">
                        Added — {region.kind === "ours" ? OURS_LABEL : THEIRS_LABEL}
                      </p>
                      <pre
                        data-dm-combine-added={region.kind}
                        data-dm-combine-append=""
                        className={REGION_PRE_CLASSES}
                      >
                        <span className="text-zinc-500">{region.base}</span>
                        <ins className="bg-green-200/70 text-zinc-800 no-underline">{appended}</ins>
                      </pre>
                    </div>
                  </CombineCard>
                );
              }
              return (
                <CombineCard key={key} title={title}>
                  <ConflictDiffView
                    region={oneSidedWire(key, region)}
                    oursModifiedAt={undefined}
                    theirsModifiedAt={undefined}
                  />
                </CombineCard>
              );
            }
            // conflict
            return (
              <ConflictRegionView
                key={region.id}
                region={{
                  kind: "conflict",
                  id: region.id,
                  base: region.base,
                  ours: region.ours,
                  theirs: region.theirs,
                  ours_label: OURS_LABEL,
                  theirs_label: THEIRS_LABEL,
                  annotation: region.annotation,
                }}
                availableVerbs={COMBINE_VERBS}
                chosen={choices.get(region.id)}
                onChoose={(verb) => handleChoose(region.id, verb)}
                onCustomText={(text) => handleCustomText(region.id, text)}
                oursModifiedAt={undefined}
                theirsModifiedAt={undefined}
                registerRef={() => {
                  /* no "Next unresolved" here — the cards are in document order */
                }}
              />
            );
          })}
        </div>
      </ConflictPanelShell>
    </div>
  );
}
