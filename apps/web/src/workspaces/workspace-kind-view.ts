// Presentation vocabulary for the workspace kinds (issue #257, D2/D3/D7).
//
// One place for the glyph, the word, the chooser copy and the adoption-hint
// copy, so the picker, the create forms and the phone switcher can never
// disagree about what a Dashboard is called or which mark stands for a Skill.
//
// The LABELS themselves come from `@draftmesh/contracts/workspace-kind`
// (WORKSPACE_KIND_LABELS) — never re-spelled here. What this module adds is
// the web surface's own presentation: the text glyph, the "Not chosen" word
// for a null kind, and the copy rule of D7 (never say "workspace" where a
// kind noun fits).
//
// Memory is not a kind this server offers. Contracts still lists it, so the
// exhaustive records below keep an entry for it, but nothing here offers it:
// it is never a create card, a filter chip, a retype choice or an adoption
// hint, and a row that still says `memory` behaves as a project.

import {
  WORKSPACE_KINDS,
  WORKSPACE_KIND_LABELS,
  type WorkspaceKind,
  type WorkspaceLooksLike,
} from "@draftmesh/contracts";

/**
 * The mark for each kind, plus the untyped case. Text glyphs rather than
 * inline SVG: they inherit the row's color and size for free, and every one
 * is decorative — the kind WORD sits beside it on every surface, so nothing
 * here is the only carrier of meaning (the repo's never-color-alone rule,
 * applied to shape).
 */
export const WORKSPACE_KIND_GLYPHS: Record<WorkspaceKind, string> = {
  project: "▣",
  skill: "✦",
  dashboard: "▤",
  prototype: "◧",
  memory: "◆",
};

/** The mark for a workspace whose kind was never chosen. */
export const UNTYPED_GLYPH = "○";

/** What a null kind is called in the UI — never "Untyped" on a row. */
export const UNCHOSEN_KIND_LABEL = "Not chosen";

/**
 * The kinds a person may choose — on the create forms and in the landing
 * header's retype menu. Contracts' WORKSPACE_KINDS minus `memory`.
 */
export const CHOOSABLE_WORKSPACE_KINDS: readonly WorkspaceKind[] = WORKSPACE_KINDS.filter(
  (kind) => kind !== "memory"
);

export function kindGlyph(kind: WorkspaceKind | null | undefined): string {
  return kind === null || kind === undefined ? UNTYPED_GLYPH : WORKSPACE_KIND_GLYPHS[kind];
}

/** The kind noun a person reads. `null` reads as "Not chosen", never blank. */
export function kindWord(kind: WorkspaceKind | null | undefined): string {
  return kind === null || kind === undefined ? UNCHOSEN_KIND_LABEL : WORKSPACE_KIND_LABELS[kind];
}

/**
 * The kind noun, or `null` when nobody chose one (epic #406, Phase 2).
 *
 * The settled rule for the switcher and the Manage table: **a kind word
 * prints only where a kind was chosen.** "Not chosen" on every untyped row
 * was a column of noise that said nothing about the workspace and everything
 * about a field the person had never been asked to fill in — so those
 * surfaces omit the chip entirely rather than printing a placeholder.
 *
 * `kindWord` is deliberately kept: the landing header's kind MENU and the
 * phone switcher's row meta still need a word for the null case, because
 * there "Not chosen" is an option you can pick, not a label you are stuck
 * with. Use this one wherever the word is a READOUT.
 */
export function kindWordOrNull(kind: WorkspaceKind | null | undefined): string | null {
  return kind === null || kind === undefined ? null : WORKSPACE_KIND_LABELS[kind];
}

/** One filter chip: the value it selects and the word on it. */
export interface KindFilterChip {
  /** `"all"`, a kind, or `"untyped"` (kind === null). */
  value: KindFilter;
  label: string;
  count: number;
}

export type KindFilter = "all" | WorkspaceKind | "untyped";

/** The chip row's labels, in the order the prototype shows them. */
export const KIND_FILTER_LABELS: Record<KindFilter, string> = {
  all: "All",
  project: "Projects",
  skill: "Skills",
  dashboard: "Dashboards",
  prototype: "Prototypes",
  memory: "Memory",
  untyped: "Untyped",
};

export const KIND_FILTER_ORDER: readonly KindFilter[] = [
  "all",
  ...CHOOSABLE_WORKSPACE_KINDS,
  "untyped",
];

/** True when `kind` belongs in the bucket `filter` names. */
export function matchesKindFilter(filter: KindFilter, kind: WorkspaceKind | null): boolean {
  if (filter === "all") return true;
  if (filter === "untyped") return kind === null;
  return kind === filter;
}

/**
 * The chip row for a list of kinds, counts included. Counts are over the
 * WHOLE list the caller can see, not the filtered view — a chip that counted
 * only what is already on screen would read 0 for every bucket but the
 * selected one.
 */
export function kindFilterChips(kinds: readonly (WorkspaceKind | null)[]): KindFilterChip[] {
  return KIND_FILTER_ORDER.map((value) => ({
    value,
    label: KIND_FILTER_LABELS[value],
    count: kinds.filter((kind) => matchesKindFilter(value, kind)).length,
  }));
}

/** The kind cards on the create forms: what the kind is, and what it writes. */
export interface KindCardCopy {
  kind: WorkspaceKind;
  label: string;
  glyph: string;
  /** One line: what this kind is for. */
  description: string;
  /** "Creates: …" — exactly what the scaffold writes (workspace-scaffold.ts). */
  creates: string;
}

export const KIND_CARDS: readonly KindCardCopy[] = CHOOSABLE_WORKSPACE_KINDS.map((kind) => ({
  kind,
  label: WORKSPACE_KIND_LABELS[kind],
  glyph: WORKSPACE_KIND_GLYPHS[kind],
  description: {
    project: "Anything: documents, folders, a README. The default shape.",
    skill: "An Agent Skill in the open cross-harness format, ready to export.",
    dashboard: "A page over data — an entry page that reads sibling JSON documents.",
    prototype: "A page that is the subject of a review, with a sign-off state.",
    // Not offered (CHOOSABLE_WORKSPACE_KINDS); kept for the exhaustive record.
    memory: "Anything: documents, folders, a README. The default shape.",
  }[kind],
  creates: {
    project: "Creates: nothing — an empty folder",
    skill: "Creates: SKILL.md",
    dashboard: "Creates: index.html + data.json",
    prototype: "Creates: index.html",
    memory: "Creates: nothing — an empty folder",
  }[kind],
}));

/**
 * The adoption hint for a workspace whose contents look like something but
 * whose kind was never chosen (D2). `looksLike: "page"` cannot tell a
 * dashboard from a prototype, so it offers both — and "Keep as project",
 * which is a real choice (`kind: "project"`) that silences the hint.
 * `looksLike: "memory"` offers nothing: memory is not a kind this server
 * offers.
 *
 * Returns null when there is nothing to offer.
 */
export function adoptionHint(
  looksLike: WorkspaceLooksLike | undefined,
  kind: WorkspaceKind | null
): { lead: string; choices: readonly WorkspaceKind[] } | null {
  if (kind !== null) return null;
  if (looksLike === "skill") return { lead: "Looks like a skill", choices: ["skill"] };
  if (looksLike === "page") {
    return { lead: "Looks like a page", choices: ["dashboard", "prototype", "project"] };
  }
  return null;
}

/** The button word for adopting `kind` from a hint. "Keep as project" for project. */
export function adoptChoiceLabel(kind: WorkspaceKind): string {
  return kind === "project" ? "Keep as project" : `Use as ${WORKSPACE_KIND_LABELS[kind].toLowerCase()}`;
}
