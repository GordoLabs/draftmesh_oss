import type { DaemonRequest } from "./connection-store";
import { UI_EVENT_PATH, UI_EVENT_DIMENSIONS, type UiEventName } from "@draftmesh/contracts/ui-events";

/** Best-effort hosted navigation count. The payload has a fixed vocabulary. */
export function recordUiEvent(
  request: DaemonRequest,
  eventName: UiEventName,
  dimension: (typeof UI_EVENT_DIMENSIONS)[UiEventName][number] = "",
): void {
  void request(UI_EVENT_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ eventName, dimension }),
  }).catch(() => {});
}

/**
 * The guide's topic id as one of the values `web.help.open` accepts.
 *
 * The KPI is "which part of the product did someone have to look up", not
 * "which page did they land on", so the guide's nine topics fall into three
 * buckets: `getting_started`; `administration` for the one topic about running
 * the server (roles, members, agents' roles and the policy file); and `other`
 * for everything about working with documents.
 */
export function helpTopicDimension(
  topicId: string,
): (typeof UI_EVENT_DIMENSIONS)["web.help.open"][number] {
  switch (topicId) {
    case "getting-started":
      return "getting_started";
    case "roles-and-policy":
      return "administration";
    default:
      return "other";
  }
}
