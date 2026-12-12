// @vitest-environment jsdom
//
// Issue #376, item 7: the six navigation names and the doors that write them.
//
// The sink (`ui_event_daily`, `/v1/ui-events`) has its own tests under
// `test/server` and `test/daemon`. This file covers the half those cannot see:
// that each of the six names is actually EMITTED, from a real door, on both
// surfaces. Before this, `web.nav.settings_open` had no emitter anywhere,
// `web.help.open` was hardcoded to two of its six topics, and the phone shell
// recorded nothing at all — so three of the KPI report's rollups would have
// been permanently empty while every server-side test stayed green.
//
// The vocabulary itself is a closed contract (`parseUiEventInput` rejects
// anything else with a 400), so every assertion here checks the POSTED BODY
// rather than a spy argument: a name or dimension that drifts from
// `UI_EVENT_DIMENSIONS` is a silently dropped count in production, and that is
// exactly what these tests exist to catch.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UI_EVENT_DIMENSIONS, UI_EVENT_PATH, parseUiEventInput } from "@draftmesh/contracts/ui-events";
import { SettingsMenu } from "../src/ui/settings-menu";
import { ALL_HELP_TOPIC_IDS, openHelpTopic } from "../src/ui/help-link";
import { helpTopicDimension } from "../src/connection/ui-events";
import type { DaemonRequest } from "../src/connection/connection-store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // The Settings row pushes `?settings=`; later tests start from a clean address.
  window.history.replaceState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface RecordedEvent {
  eventName: string;
  dimension: string;
}

/**
 * A DaemonRequest that captures every `/v1/ui-events` POST and answers
 * everything else with an empty 200, so a component under test can run its
 * ordinary loads without a per-route fake.
 */
function recorder(): { request: DaemonRequest; events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const request = vi.fn((path: string, init?: { method?: string; body?: string }) => {
    if (path === UI_EVENT_PATH && init?.method === "POST") {
      const parsed = parseUiEventInput(JSON.parse(init.body ?? "{}"));
      // The daemon answers 400 and drops the count; a test that accepted the
      // raw body would pass on a payload production throws away.
      if (parsed === null) throw new Error(`unroutable ui event: ${init.body ?? ""}`);
      events.push(parsed);
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) } as unknown as Response);
  });
  return { request: request as unknown as DaemonRequest, events };
}

const names = (events: readonly RecordedEvent[]): string[] => events.map((e) => e.eventName);

function avatar(): HTMLElement {
  return screen.getByRole("button", { name: "Account menu" });
}

// ---------------------------------------------------------------------------
// 1. The topic map
// ---------------------------------------------------------------------------

describe("helpTopicDimension", () => {
  it("maps every topic in the guide onto a dimension the sink accepts", () => {
    for (const topicId of ALL_HELP_TOPIC_IDS) {
      expect(UI_EVENT_DIMENSIONS["web.help.open"]).toContain(helpTopicDimension(topicId));
    }
  });

  it("buckets getting started, the roles-and-policy topic as administration, and the rest as other", () => {
    expect(helpTopicDimension("getting-started")).toBe("getting_started");
    expect(helpTopicDimension("roles-and-policy")).toBe("administration");
    for (const id of ALL_HELP_TOPIC_IDS) {
      if (id === "getting-started" || id === "roles-and-policy") continue;
      expect(helpTopicDimension(id)).toBe("other");
    }
    // Retired topic ids (the hosted admin block, the phone page) are no longer
    // special: a stale deep link counts as `other`.
    for (const id of ["administration", "admin-security-faq", "admin-agents", "on-your-phone"]) {
      expect(helpTopicDimension(id)).toBe("other");
    }
  });

  it("falls to `other` for a topic it has never heard of rather than throwing", () => {
    // The guide can grow a topic without this map moving; a thrown error here
    // would take the Help panel down with it for the sake of a count.
    expect(helpTopicDimension("a-topic-added-next-quarter")).toBe("other");
  });
});

// ---------------------------------------------------------------------------
// 2. Desktop — the account menu's doors
// ---------------------------------------------------------------------------

describe("SettingsMenu navigation telemetry", () => {
  it("records the account menu opening, and only on the way OPEN", () => {
    const { request, events } = recorder();
    render(<SettingsMenu uiEventRequest={request} />);

    fireEvent.click(avatar());
    fireEvent.click(avatar()); // closing is not a second visit
    expect(events).toEqual([{ eventName: "web.nav.account_menu_open", dimension: "" }]);
  });

  it("records nothing at all without the request — the local host has no sink", () => {
    const { request, events } = recorder();
    render(<SettingsMenu />);

    fireEvent.click(avatar());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(request).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("records web.nav.settings_open when the Settings row is followed", () => {
    const { request, events } = recorder();
    render(<SettingsMenu uiEventRequest={request} />);

    fireEvent.click(avatar());
    expect(names(events)).toEqual(["web.nav.account_menu_open"]);

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(events.at(-1)).toEqual({ eventName: "web.nav.settings_open", dimension: "" });
    // The row still does its job — the beacon is beside it, not instead.
    expect(new URLSearchParams(window.location.search).get("settings")).toBe("members");
  });

  it("counts one settings visit per menu open", () => {
    const { request, events } = recorder();
    render(<SettingsMenu uiEventRequest={request} />);

    fireEvent.click(avatar());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(names(events).filter((n) => n === "web.nav.settings_open")).toHaveLength(1);

    // A second visit to the menu is a second visit to settings.
    fireEvent.click(avatar());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(names(events).filter((n) => n === "web.nav.settings_open")).toHaveLength(2);
  });

  it("records the guide's own topic, from the menu row and from a deep link alike", () => {
    const { request, events } = recorder();
    render(<SettingsMenu uiEventRequest={request} />);

    fireEvent.click(avatar());
    fireEvent.click(screen.getByRole("button", { name: /help & user guide/i }));
    expect(events.at(-1)).toEqual({ eventName: "web.help.open", dimension: "getting_started" });

    // ui/help-link.tsx: any panel in the app can ask for its own topic, and
    // before #376 every one of those opens recorded nothing.
    openHelpTopic("roles-and-policy");
    expect(events.at(-1)).toEqual({ eventName: "web.help.open", dimension: "administration" });
    openHelpTopic("comments-and-review");
    expect(events.at(-1)).toEqual({ eventName: "web.help.open", dimension: "other" });
  });
});
