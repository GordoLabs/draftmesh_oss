// Epic #406 Phase 3 — "every panel and dialog deep-links to its Help topic".
//
// One quiet "Help" link-button, and one window event that carries the topic id
// to whoever owns the guide. The link deliberately knows NOTHING about the
// settings menu: the panel that renders HelpPanel listens for HELP_OPEN_EVENT
// and opens it with `initialTopicId`, so a dialog nested three levels down can
// point at its topic without threading a callback through every parent.

import type { JSX } from "react";
import { HELP_TOPIC_METADATA, type HelpTopicId } from "../help/topics";

// ---------------------------------------------------------------------------
// Topic ids
// ---------------------------------------------------------------------------

/** Topic ids derive from the same lightweight metadata used by links and navigation. */
export type { HelpTopicId } from "../help/topics";

/** Every member of {@link HelpTopicId}, in the guide's own order. */
export const ALL_HELP_TOPIC_IDS: readonly HelpTopicId[] = HELP_TOPIC_METADATA.map(
  (topic) => topic.id
);

// ---------------------------------------------------------------------------
// The event
// ---------------------------------------------------------------------------

/** `CustomEvent<{ topicId: HelpTopicId }>` on `window`. */
export const HELP_OPEN_EVENT = "dm-open-help";

export interface HelpOpenDetail {
  topicId: HelpTopicId;
}

/**
 * Ask whoever owns the guide to open `topicId`.
 *
 * A no-op when nothing is listening — deliberately. Every surface that renders
 * a HelpLink is inside the shell that mounts the settings menu, but a test or
 * a storybook-style harness may render one alone, and a thrown event with no
 * listener is the honest outcome there.
 */
export function openHelpTopic(topicId: HelpTopicId): void {
  window.dispatchEvent(
    new CustomEvent<HelpOpenDetail>(HELP_OPEN_EVENT, { detail: { topicId } }),
  );
}

// ---------------------------------------------------------------------------
// HelpLink
// ---------------------------------------------------------------------------

// `dm-hit-target` (styles.css, #778): the visual stays a quiet 12px word (or the
// inspector's 13px "?"), but the pointer target is at least 24x24 CSS px.
const HELP_LINK_CLASSES =
  "dm-hit-target text-[12px] font-medium text-zinc-500 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

export interface HelpLinkProps {
  topicId: HelpTopicId;
  /** Defaults to "Help". */
  label?: string;
  /** Appended to the base classes — never replaces them. */
  className?: string;
  /**
   * What the accessible name leads with (issue #767). "topic" (the default)
   * is "Help: {title}". "label" is for a link whose visible label is itself a
   * meaningful phrase — "How export works" — so a screen reader hears the
   * same words a sighted user reads: "How export works (Help: Workspaces,
   * storage and export)".
   */
  accessibleName?: "topic" | "label";
}

/**
 * The quiet 12px "Help" affordance a panel or dialog puts next to its title.
 *
 * The visible label is short by design ("Help"), so the accessible name
 * carries the destination: "Help: Comments & review". The title comes from
 * HELP_TOPICS rather than from the caller, so a renamed topic renames every
 * link to it in one edit.
 */
export function HelpLink(props: HelpLinkProps): JSX.Element {
  const title = HELP_TOPIC_METADATA.find((topic) => topic.id === props.topicId)?.title ?? props.topicId;
  const label = props.label ?? "Help";
  const ariaLabel =
    props.accessibleName === "label" ? `${label} (Help: ${title})` : `Help: ${title}`;
  return (
    <button
      type="button"
      className={
        props.className === undefined
          ? HELP_LINK_CLASSES
          : `${HELP_LINK_CLASSES} ${props.className}`
      }
      aria-label={ariaLabel}
      onClick={() => openHelpTopic(props.topicId)}
    >
      {label}
    </button>
  );
}
