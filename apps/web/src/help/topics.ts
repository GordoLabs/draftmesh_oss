// Lightweight Help navigation data. Keep this module free of `?raw` imports:
// links and Settings use it during ordinary app startup, while the guide's
// markdown belongs to the lazy HelpPanel chunk.
//
// `getting-started` stays first: the account menu's "Help & user guide" row
// opens HELP_TOPIC_METADATA[0]. The ids are deep-link contracts (HelpLink,
// initialTopicId); a title may change, an id should not.
export const HELP_TOPIC_METADATA = [
  { id: "getting-started", title: "Getting started" },
  { id: "workspaces-and-sync", title: "Workspaces, storage and export" },
  { id: "reading-editing-suggesting", title: "Reading, editing & suggesting" },
  { id: "comments-and-review", title: "Comments & review" },
  { id: "supported-files", title: "Supported file types" },
  { id: "data-driven-pages", title: "Data-driven pages" },
  { id: "ai-assistants", title: "Agents" },
  { id: "history-and-search", title: "History, restore & search" },
  { id: "roles-and-policy", title: "People, roles and policy" },
] as const;

export type HelpTopicId = (typeof HELP_TOPIC_METADATA)[number]["id"];
