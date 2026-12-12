/** Content-free navigation and welcome-tour facts retained only as tenant/day aggregates. */
export const UI_EVENT_PATH = "/v1/ui-events";
export const UI_EVENT_DIMENSIONS = {
  "web.nav.account_menu_open": [""],
  "web.nav.settings_open": [""],
  "web.help.open": ["getting_started", "administration", "billing", "security", "phone", "other"],
  "web.admin.section_open": ["overview", "people", "billing", "access", "audit", "sso", "security", "agents", "other"],
  "web.billing.open": ["account", "console", "seat_tile", "refusal", "deep_link", "mobile"],
  "web.support.open": [""],
  // #1013: the welcome tour's three fixed-choice questions. Each option a
  // person picks is one count under the organization and UTC day — the same
  // fact the six doors above keep, with the same absence of actor and text.
  // The option VALUES are the vocabulary; a survey card can offer nothing
  // outside it (apps/web walkthrough catalog test).
  "web.onboarding.use_case": ["specs_and_plans", "agent_coauthoring", "review_and_signoff", "team_knowledge", "personal_notes", "other"],
  "web.onboarding.collaborators": ["solo", "solo_with_agents", "small_team", "team_with_agents", "external_reviewers"],
  "web.onboarding.role": ["builder", "owner_pm", "reviewer", "admin", "other"],
  // #1013: whether a walkthrough was started, finished or skipped, by its id.
  "web.walkthrough.start": ["welcome", "review_loop", "assistants"],
  "web.walkthrough.complete": ["welcome", "review_loop", "assistants"],
  "web.walkthrough.skip": ["welcome", "review_loop", "assistants"],
} as const;

export type UiEventName = keyof typeof UI_EVENT_DIMENSIONS;
export interface UiEventInput { eventName: UiEventName; dimension: string }

export function parseUiEventInput(value: unknown): UiEventInput | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).sort().join(",") !== "dimension,eventName") return null;
  if (typeof input.eventName !== "string" || typeof input.dimension !== "string") return null;
  if (!(input.eventName in UI_EVENT_DIMENSIONS)) return null;
  const eventName = input.eventName as UiEventName;
  if (!(UI_EVENT_DIMENSIONS[eventName] as readonly string[]).includes(input.dimension)) return null;
  return { eventName, dimension: input.dimension };
}
