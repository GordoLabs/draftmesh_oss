// The in-app user guide (account menu → "Help & user guide").
//
// Each topic is a markdown file imported as raw text and rendered with the
// same ProseMarkdown renderer documents use, so the guide always matches the
// app's own typography. The guide is text only: it carries no images.

import gettingStarted from "./content/getting-started.md?raw";
import workspacesAndSync from "./content/workspaces-and-sync.md?raw";
import readingEditingSuggesting from "./content/reading-editing-suggesting.md?raw";
import commentsAndReview from "./content/comments-and-review.md?raw";
import supportedFiles from "./content/supported-files.md?raw";
import dataDrivenPages from "./content/data-driven-pages.md?raw";
import aiAssistants from "./content/ai-assistants.md?raw";
import historyAndSearch from "./content/history-and-search.md?raw";
import rolesAndPolicy from "./content/roles-and-policy.md?raw";
import { HELP_TOPIC_METADATA, type HelpTopicId } from "./topics";

export interface HelpTopic {
  id: string;
  /** Short label shown in the topic nav. */
  title: string;
  /** Markdown source rendered in the content pane. */
  content: string;
}

// Keyed by id, not by position: a Record over HelpTopicId makes a missing or
// extra topic a type error, and a reordered metadata list cannot hand one
// topic another topic's text.
const CONTENT: Readonly<Record<HelpTopicId, string>> = {
  "getting-started": gettingStarted,
  "workspaces-and-sync": workspacesAndSync,
  "reading-editing-suggesting": readingEditingSuggesting,
  "comments-and-review": commentsAndReview,
  "supported-files": supportedFiles,
  "data-driven-pages": dataDrivenPages,
  "ai-assistants": aiAssistants,
  "history-and-search": historyAndSearch,
  "roles-and-policy": rolesAndPolicy,
};

/** The guide's topics, in HELP_TOPIC_METADATA order (the first is the default). */
export const HELP_TOPICS: readonly HelpTopic[] = HELP_TOPIC_METADATA.map((meta) => ({
  id: meta.id,
  title: meta.title,
  content: CONTENT[meta.id],
}));
