// STORY-006 part 2: the interactive NodeView for the `markerChip` PM node
// (mirrors pm-islands.ts's structure). Unlike opaqueBlock, a chip carries NO
// preservation guard — the product decision is "deletable-but-orphans-the-
// marker" (option (b)): a selection delete or type-over is allowed to sweep
// a chip away, and the underlying marker's bytes are instead kept alive by
// pm-serialize.ts re-emitting them at the end of the document. This file
// only owns the chip's live rendering/click affordance; it never blocks or
// reinserts a delete.
import { Node } from "@tiptap/core";
import type { AnyExtension, NodeViewRendererProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView as PMNodeView } from "@tiptap/pm/view";

import { MarkerChip, markerChipGlyph } from "./pm-schema";

/** Response-only daemon state for a marker, looked up by id — never derivable from source bytes at parse time (see packages/contracts Annotation). */
export interface AnnotationState {
  orphaned?: boolean;
  payloadInvalid?: boolean;
}

export interface MarkerChipOptions {
  /** Invoked when the user clicks a chip; keys the existing margin-card/list flows on marker id. */
  onMarkerClick?: (markerId: string) => void;
  /** Looks up a marker's daemon-computed state by id. Returning undefined means "unknown to the daemon list" — render as a normal chip. */
  getAnnotationState?: (markerId: string) => AnnotationState | undefined;
}

/** Capitalize a marker type for the chip's fallback aria-label ("comment" -> "Comment"). Duplicated from pm-schema.ts's renderHTML rule (same register as pm-islands.ts's own kindLabel) so this file stays a self-contained NodeView module. */
function capitalize(word: string): string {
  return word.length > 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

/** Read markerChip attrs defensively — a node constructed without the usual attrs must still render a chip. */
function readChipAttrs(node: PMNode): { markerId: string; markerType: string; author: string | null } {
  const { markerId, markerType, author } = node.attrs as {
    markerId?: unknown;
    markerType?: unknown;
    author?: unknown;
  };
  return {
    markerId: typeof markerId === "string" ? markerId : "",
    markerType: typeof markerType === "string" ? markerType : "comment",
    author: typeof author === "string" ? author : null,
  };
}

function createMarkerChipNodeView(node: PMNode, options: MarkerChipOptions): PMNodeView {
  const { markerId, markerType, author } = readChipAttrs(node);
  const label = author !== null ? `${capitalize(markerType)} by ${author}` : capitalize(markerType);

  const chip = document.createElement("span");
  // Attribute (not the `.contentEditable` IDL property) for the same reason
  // as pm-islands.ts: jsdom's reflection back onto the attribute is
  // unreliable, and the attribute is what CSS/assistive tech/tests observe.
  chip.setAttribute("contenteditable", "false");
  chip.className = "dm-marker-chip";
  chip.dataset.markerId = markerId;
  chip.dataset.markerType = markerType;
  chip.setAttribute("aria-label", label);
  // The glyph rule is pm-schema.ts's markerChipGlyph — IMPORTED, not
  // re-stated, so the headless renderHTML and this live NodeView can never
  // disagree: pencil = suggestion, ❓ = question, 💬 = everything else.
  // (`capitalize` above is duplicated for self-containment; the glyph is not,
  // because a drift there is a user-visible wrong icon.)
  chip.textContent = markerChipGlyph(markerType);

  // A marker unknown to the daemon list (lookup undefined) renders as a
  // normal chip — orphaned/payloadInvalid are additive, never a reason to
  // withhold rendering (both must stay visible, never silently vanish).
  const state = options.getAnnotationState?.(markerId);
  if (state?.orphaned) {
    chip.classList.add("dm-marker-chip-orphaned");
    chip.setAttribute("data-orphaned", "");
  }
  if (state?.payloadInvalid) {
    chip.setAttribute("data-payload-invalid", "");
  }

  chip.addEventListener("click", (event) => {
    event.stopPropagation();
    options.onMarkerClick?.(markerId);
  });

  return {
    dom: chip,
    // Static content rendered once from attrs — never mutated in place, so
    // any DOM mutation ProseMirror observes here is ours and safe to ignore
    // (mirrors pm-islands.ts's createIslandNodeView).
    ignoreMutation: () => true,
    // The chip is a single atomic, non-editable unit: swallow every event so
    // ProseMirror never tries to interpret a click as a selection gesture
    // inside it. Deletion still works because it's driven by the SURROUNDING
    // selection/backspace/delete logic acting on the chip as one atom, not
    // by any event handled here.
    stopEvent: () => true,
  };
}

/**
 * markerChip re-created with a locked, clickable NodeView. Same node
 * name/attrs/group as MarkerChip (only the view differs), so it's a drop-in
 * replacement wherever MarkerChip is used in an extensions list — exactly
 * like pm-islands.ts's OpaqueBlockWithView.
 */
export const MarkerChipWithView = MarkerChip.extend<MarkerChipOptions>({
  addOptions() {
    return {
      onMarkerClick: undefined,
      getAnnotationState: undefined,
    };
  },

  addNodeView() {
    return (props: NodeViewRendererProps) => createMarkerChipNodeView(props.node, this.options);
  },
});

/**
 * The single extension a live (DOM-backed) PmEditor needs on top of the
 * headless pm-schema.ts markerChip: MarkerChipWithView (replaces plain
 * MarkerChip). No preservation-guard counterpart here — see the file header.
 */
export function markerChipExtensions(options: MarkerChipOptions): AnyExtension[] {
  return [MarkerChipWithView.configure(options)];
}
