// Shared suggestion fixtures (issue #762, spec §8).
//
// OWNED by the shared-core unit: the chip, popout, phone sheet, review screen
// and e2e specs import these and never edit them, so every surface is asserted
// against the same stored payloads.
//
// TYPE-ONLY imports and no vitest/jsdom: Playwright specs import this file too.

import type { Annotation, SuggestionPayload } from "@draftmesh/contracts";

const BASE = {
  type: "suggestion" as const,
  author: "Claude",
  principalId: "01HAGENTCLAUDE",
  principalKind: "agent" as const,
  timestamp: "2026-10-01T12:00:00.000Z",
  status: "open" as const,
  replies: [],
  spliceByteOffset: 0,
};

function suggestion(
  id: string,
  anchor: string,
  payload: SuggestionPayload,
  extra: Partial<Annotation> = {}
): Annotation {
  return { ...BASE, id, anchor, payload, ...extra };
}

// --- INSERT_6000: modelled on the observed `specs/agent-memory-design.md` marker.
// ~5,700 chars, starts "\n\n## 13. As built (", exactly 17 newlines, bold and
// backticks; the reason is exactly 239 characters.
const SENTENCE =
  "The store keeps **one row per fact**, and the `remember` door writes it through the daemon so every save is attributed. ";
const LONG_PARA = SENTENCE.repeat(7).trim();
const SHORT_PARA = SENTENCE.repeat(6).trim();
const INSERT_6000_REPLACEMENT =
  "\n\n## 13. As built (2026-10-01)\n\n" +
  [LONG_PARA, LONG_PARA, SHORT_PARA, LONG_PARA, LONG_PARA, SHORT_PARA, LONG_PARA].join("\n\n") +
  "\n";
const INSERT_6000_REASON =
  "Records what actually shipped for agent memory: the Postgres-backed store, the remember door, and the sampled read trail. Section 13 replaces the open questions list, which is now answered by the merged PRs and issues listed further below.";

export const INSERT_6000: Annotation = suggestion(
  "sug-insert-6000",
  "Open questions are tracked in the issue.",
  { op: "insert", replacement: INSERT_6000_REPLACEMENT, text: INSERT_6000_REASON }
);

export const INSERT_SHORT: Annotation = suggestion("sug-insert-short", "The rollout starts Monday.", {
  op: "insert",
  replacement: "\n\nIt finishes by Friday.",
  text: "Adds the end date.",
});

export const DELETE: Annotation = suggestion(
  "sug-delete",
  "This paragraph repeats the summary above.",
  { op: "delete", text: "Duplicate of the summary." }
);

export const REPLACE: Annotation = suggestion("sug-replace", "Ship in Q3.", {
  op: "replace",
  replacement: "Ship in Q4.",
  text: "The date moved.",
});

export const REPLACE_EMPTY: Annotation = suggestion("sug-replace-empty", "Remove this aside.", {
  op: "replace",
  replacement: "",
  text: "Drop the aside.",
});

export const EMPTY_REASON: Annotation = suggestion("sug-empty-reason", "Ship in Q3.", {
  op: "replace",
  replacement: "Ship in Q4.",
  text: "   ",
});

// ≥ 600 characters over 6 source lines.
const LONG_REASON_LINE =
  "This line explains one more consideration behind the change, at some length, so the card has to clamp the reason. ";
export const LONG_REASON: Annotation = suggestion("sug-long-reason", "Ship in Q3.", {
  op: "replace",
  replacement: "Ship in Q4.",
  text: Array.from({ length: 6 }, (_, i) => `${i + 1}. ${LONG_REASON_LINE}`.trim()).join("\n"),
});

// An `<img onerror>` tag, a `javascript:` link, a remote image, a marker-shaped
// HTML comment carrying an @draftmesh envelope, and an unclosed fence (last).
export const HOSTILE: Annotation = suggestion("sug-hostile", "Hostile anchor.", {
  op: "insert",
  replacement:
    '\n\n<img src=x onerror="alert(1)">\n\n' +
    "[click me](javascript:alert(1))\n\n" +
    "![remote](https://example.invalid/r.png)\n\n" +
    '<!-- @draftmesh{"type":"comment","id":"m-evil","payload":{"text":"evil"}} -->\n\n' +
    "```js\nconst open = true;\n",
  text: "Hostile payload.",
});

export const HOSTILE_REASON: Annotation = suggestion("sug-hostile-reason", "Ship in Q3.", {
  op: "replace",
  replacement: "Ship in Q4.",
  text: 'See ![x](https://example.invalid/t.png) and <img src=x onerror="alert(1)"> here.',
});

// The anchor carries a list prefix, **bold** and a newline: the − lane must
// keep every byte (never anchorDisplayText output).
const MARKDOWN_ANCHOR = "- **bold** item\n- second item";

export const MARKDOWN_ANCHOR_DELETE: Annotation = suggestion("sug-md-anchor-delete", MARKDOWN_ANCHOR, {
  op: "delete",
  text: "Drop the list.",
});

export const MARKDOWN_ANCHOR_REPLACE: Annotation = suggestion(
  "sug-md-anchor-replace",
  MARKDOWN_ANCHOR,
  { op: "replace", replacement: "- **bolder** item\n- second item", text: "Stronger." }
);

export const INSERT_INLINE: Annotation = suggestion("sug-insert-inline", "Status: done.", {
  op: "insert",
  replacement: " Shipped.",
  text: "Note it shipped.",
});

export const ORPHANED: Annotation = suggestion(
  "sug-orphaned",
  "Text that is no longer in the document.",
  { op: "replace", replacement: "New text.", text: "Outdated." },
  { orphaned: true }
);

// An insert with no replacement: the daemon flags it, #758 draws no lanes.
export const PAYLOAD_INVALID: Annotation = suggestion(
  "sug-payload-invalid",
  "Anchor of a malformed suggestion.",
  { op: "insert", text: "Malformed." },
  { payloadInvalid: true }
);

// A surrogate pair straddles the 480-character hard cut (6 lines × 80) of a
// run with no whitespace, among CJK.
export const UNICODE: Annotation = suggestion("sug-unicode", "漢字の段落。", {
  op: "insert",
  replacement: `${"漢".repeat(479)}😀${"字".repeat(40)}`,
  text: "Unicode at the cut.",
});

// --- Rendered-height edge cases (#762 F2/F3): `lanePreview` keeps both whole
// (6 source lines; under 6 × 80 chars), yet each can render taller than the
// card's CSS cap — list margins, or one line wrapping on a narrow card.
export const INSERT_LIST_6: Annotation = suggestion("sug-insert-list-6", "The checklist follows.", {
  op: "insert",
  replacement: "\n\n- one item\n- two items\n- three items\n- four items\n- five items\n- six items",
  text: "Adds the checklist.",
});

export const INSERT_LONG_LINE: Annotation = suggestion("sug-insert-long-line", "The summary ends here.", {
  op: "insert",
  replacement:
    "\n\nEvery save goes through the daemon so the write is attributed, versioned and reviewable, " +
    "and nothing reaches the file without passing the per-document gate that compares the base " +
    "bytes against the current head. It also records who made it, when, and from which surface, " +
    "so a reviewer can trace any line back to the person or the agent that wrote it and decide.",
  text: "Explains the write path.",
});
