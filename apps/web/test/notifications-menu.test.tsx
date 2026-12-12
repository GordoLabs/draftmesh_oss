// @vitest-environment jsdom
//
// The header notifications menu (issue #939, specs/notifications-menu-design.md).
//
//   - the bell's name and badge at zero and above (D1), from `waitingItems`;
//   - the popover lists exactly `waitingItems`' rows, in its order (D3);
//   - a row opens its item and closes; the cap hands the rest to Home;
//   - empty / loading / failed lines, and Try again;
//   - Escape, outside press, focus restore, arrow keys (D5);
//   - the popover closes when the workspace changes;
//   - #1167 D7: a separately headed "Updates · K" group under the waiting
//     rows, never counted by the badge;
//   - #1168: a question the answer door would refuse reads "Reply".

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFICATIONS_CAP,
  NotificationsMenu,
  UPDATES_CAP,
  notificationsLabel,
  type NotificationsStatus,
} from "../src/ui/notifications-menu";
import type {
  InboxItem,
  InboxLane,
  InboxReason,
  MarkerUpdateItem,
  UpdateItem,
} from "../src/inbox/inbox-partition";
import { marker } from "./helpers";

const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);

function item(over: {
  id: string;
  reason: InboxReason;
  lane?: InboxLane;
  docPath?: string;
  dueDate?: string;
  author?: string;
  answerable?: boolean;
}): InboxItem {
  return {
    id: over.id,
    lane: over.lane ?? "comment",
    docPath: over.docPath ?? `${over.id}.md`,
    marker: marker({ id: `m-${over.id}`, author: over.author ?? "Dana Whitfield" }),
    reason: over.reason,
    at: NOW - 30 * 60_000,
    ...(over.dueDate === undefined ? {} : { dueDate: over.dueDate }),
    ...(over.answerable === undefined ? {} : { answerable: over.answerable }),
  };
}

function update(id: string, kind: MarkerUpdateItem["kind"] = "replied"): MarkerUpdateItem {
  return {
    id: `${id}.md::u-${id}::${kind}`,
    kind,
    docPath: `${id}.md`,
    marker: marker({ id: `u-${id}`, author: "Elena Ruiz" }),
    at: NOW - 60 * 60_000,
  };
}

afterEach(() => cleanup());

function renderMenu(
  items: InboxItem[],
  over: { status?: NotificationsStatus; ws?: string; updates?: UpdateItem[] } = {}
) {
  const handlers = {
    onOpenItem: vi.fn(),
    onGoHome: vi.fn(),
    onRetry: vi.fn(),
    onOpenChange: vi.fn(),
  };
  const view = (ws: string) => (
    <div>
      <button type="button">outside</button>
      <NotificationsMenu
        items={items}
        status={over.status ?? "loaded"}
        ws={ws}
        titleFor={(p) => `Title of ${p}`}
        now={NOW}
        {...(over.updates === undefined ? {} : { updates: over.updates })}
        {...handlers}
      />
    </div>
  );
  const utils = render(view(over.ws ?? "ws-a"));
  return { ...handlers, rerenderWs: (ws: string) => utils.rerender(view(ws)) };
}

const bell = () => screen.getByTestId("header-notifications-trigger");
const openMenu = () => {
  fireEvent.click(bell());
  return screen.getByRole("dialog", { name: "Notifications" });
};

describe("the bell", () => {
  it("is named 'Notifications' and carries no badge at zero", () => {
    renderMenu([]);
    expect(bell().getAttribute("aria-label")).toBe("Notifications");
    expect(screen.queryByTestId("header-notifications-badge")).toBeNull();
  });

  it("counts only items addressed to the viewer, and says so in its name", () => {
    renderMenu([
      item({ id: "a", reason: "mentioned" }),
      item({ id: "b", reason: "asked", lane: "question" }),
      // News, not work: not in `waitingItems`, so not in the count.
      item({ id: "c", reason: "replied" }),
      item({ id: "d", reason: "unanswered", lane: "question" }),
    ]);
    const badge = screen.getByTestId("header-notifications-badge");
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    expect(bell().getAttribute("aria-label")).toBe("Notifications, 2 waiting");
    expect(notificationsLabel(0)).toBe("Notifications");
  });
});

describe("the popover", () => {
  it("lists waitingItems' rows in its order — due dates first — with the lane's verb", () => {
    renderMenu([
      item({ id: "plain", reason: "mentioned" }),
      item({ id: "news", reason: "replied" }),
      item({ id: "due", reason: "signoff-requested", lane: "approval", dueDate: "2026-09-20" }),
    ]);
    const menu = openMenu();
    expect(within(menu).getByRole("heading").textContent).toBe("Waiting on you · 2");
    const rows = Array.from(menu.querySelectorAll("[data-dm-notification-row]"));
    expect(rows.map((r) => r.getAttribute("data-dm-notification-row"))).toEqual([
      "due.md",
      "plain.md",
    ]);
    expect(rows[0]?.textContent ?? "").toMatch(/requested your sign-off on Title of due\.md/);
    expect(rows[0]?.textContent ?? "").toMatch(/Review…/);
    expect(rows[1]?.textContent ?? "").toMatch(/Reply/);
  });

  it("opens the item a row names, and closes", () => {
    const target = item({ id: "q", reason: "asked", lane: "question" });
    const { onOpenItem, onOpenChange } = renderMenu([target]);
    const menu = openMenu();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(within(menu).getByText(/asked you a question/).closest("button")!);
    expect(onOpenItem).toHaveBeenCalledWith(target);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it(`shows ${NOTIFICATIONS_CAP} rows and hands the rest to Home`, () => {
    const many = Array.from({ length: NOTIFICATIONS_CAP + 3 }, (_, i) =>
      item({ id: `m${i}`, reason: "mentioned" })
    );
    const { onGoHome } = renderMenu(many);
    const menu = openMenu();
    expect(menu.querySelectorAll("[data-dm-notification-row]").length).toBe(NOTIFICATIONS_CAP);
    const home = within(menu).getByTestId("notifications-go-home");
    expect(home.textContent).toBe(`See all ${NOTIFICATIONS_CAP + 3} on Home`);
    fireEvent.click(home);
    expect(onGoHome).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("answers at zero instead of disappearing, and still offers Home", () => {
    renderMenu([item({ id: "news", reason: "replied" })]);
    const menu = openMenu();
    expect(within(menu).getByRole("heading").textContent).toBe("Waiting on you");
    expect(within(menu).getByText("Nothing is waiting on you.")).toBeTruthy();
    expect(within(menu).getByTestId("notifications-go-home").textContent).toBe("Go to Home");
  });

  it("says it is checking while the first sweep for this workspace is in flight", () => {
    renderMenu([], { status: "loading" });
    const menu = openMenu();
    expect(within(menu).getByRole("status").textContent).toBe("Checking…");
    expect(within(menu).queryByText("Nothing is waiting on you.")).toBeNull();
  });

  it("offers Try again when the sweep failed", () => {
    const { onRetry } = renderMenu([], { status: "failed" });
    const menu = openMenu();
    expect(within(menu).getByText(/Couldn.t check what.s waiting/)).toBeTruthy();
    fireEvent.click(within(menu).getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("the Updates group (#1167 D7)", () => {
  const waiting = [
    item({ id: "a", reason: "mentioned" }),
    item({ id: "b", reason: "asked", lane: "question" }),
  ];
  const news = [update("u1"), update("u2", "answered"), update("u3", "approval-outdated")];

  it("leaves the badge and the bell's name at the waiting count, and heads its own group 'Updates · 3'", () => {
    renderMenu(waiting, { updates: news });
    expect(screen.getByTestId("header-notifications-badge").textContent).toBe("2");
    expect(bell().getAttribute("aria-label")).toBe("Notifications, 2 waiting");
    const menu = openMenu();
    const headings = within(menu).getAllByRole("heading").map((h) => h.textContent);
    expect(headings).toEqual(["Waiting on you · 2", "Updates · 3"]);
    expect(menu.querySelectorAll("[data-dm-notification-row]").length).toBe(2);
    const group = within(menu).getByRole("region", { name: "Updates" });
    const rows = Array.from(group.querySelectorAll("[data-dm-notification-update-row]"));
    expect(rows.map((r) => r.getAttribute("data-dm-notification-update-row"))).toEqual([
      "u1.md",
      "u2.md",
      "u3.md",
    ]);
  });

  it("opens an update row's document at its marker, and closes", () => {
    const { onOpenItem } = renderMenu(waiting, { updates: news });
    const menu = openMenu();
    fireEvent.click(menu.querySelector('[data-dm-notification-update-row="u2.md"]')!);
    expect(onOpenItem).toHaveBeenCalledTimes(1);
    expect(onOpenItem).toHaveBeenCalledWith({ docPath: "u2.md", marker: news[1]!.marker });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it(`lists at most ${UPDATES_CAP} update rows while its heading counts them all`, () => {
    const many = Array.from({ length: UPDATES_CAP + 2 }, (_, i) => update(`n${i}`));
    renderMenu(waiting, { updates: many });
    const menu = openMenu();
    const group = within(menu).getByRole("region", { name: "Updates" });
    expect(within(group).getByRole("heading").textContent).toBe(`Updates · ${UPDATES_CAP + 2}`);
    expect(group.querySelectorAll("[data-dm-notification-update-row]").length).toBe(UPDATES_CAP);
  });

  it("says nothing is waiting, then lists the Updates, at zero waiting", () => {
    renderMenu([item({ id: "news", reason: "replied" })], { updates: [update("u1")] });
    expect(screen.queryByTestId("header-notifications-badge")).toBeNull();
    const menu = openMenu();
    expect(within(menu).getByText("Nothing is waiting on you.")).toBeTruthy();
    expect(within(menu).getByRole("region", { name: "Updates" })).toBeTruthy();
  });

  it("walks waiting rows, update rows and the footer with the arrow keys", () => {
    renderMenu([item({ id: "a", reason: "mentioned" })], { updates: [update("u1")] });
    const menu = openMenu();
    const buttons = Array.from(menu.querySelectorAll("button[data-dm-menu-row]"));
    expect(buttons.length).toBe(3);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(menu.querySelector('[data-dm-notification-update-row="u1.md"]'));
  });
});

describe("the question row's verb (#1168)", () => {
  it("reads 'Reply' for a question the answer door would refuse me, 'Answer' otherwise", () => {
    renderMenu([
      item({ id: "refused", reason: "mentioned", lane: "question", answerable: false }),
      item({ id: "mine", reason: "asked", lane: "question", answerable: true }),
    ]);
    const menu = openMenu();
    const refused = menu.querySelector('[data-dm-notification-row="refused.md"]');
    const mine = menu.querySelector('[data-dm-notification-row="mine.md"]');
    expect(refused?.textContent ?? "").toMatch(/Reply/);
    expect(refused?.textContent ?? "").not.toMatch(/Answer/);
    expect(mine?.textContent ?? "").toMatch(/Answer/);
  });
});

describe("popover mechanics", () => {
  it("moves focus in on open and back to the bell on Escape", () => {
    renderMenu([item({ id: "a", reason: "mentioned" })]);
    // A mouse open: in Safari / Firefox on macOS the clicked bell takes no
    // focus, so focus is on <body> here — it must still come back to the bell.
    expect(document.activeElement).toBe(document.body);
    const menu = openMenu();
    expect(document.activeElement).toBe(menu);
    expect(bell().getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(bell());
    expect(bell().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Escape with focus on the bell, and keeps that press from the shell", () => {
    const shellEscape = vi.fn();
    window.addEventListener("keydown", shellEscape);
    try {
      renderMenu([item({ id: "a", reason: "mentioned" })]);
      openMenu();
      bell().focus();
      fireEvent.keyDown(bell(), { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(shellEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", shellEscape);
    }
  });

  it("closes on Escape with focus on the page outside", () => {
    renderMenu([item({ id: "a", reason: "mentioned" })]);
    openMenu();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on a press outside, and not on one inside", () => {
    const { onOpenChange } = renderMenu([item({ id: "a", reason: "mentioned" })]);
    const menu = openMenu();
    fireEvent.mouseDown(menu);
    expect(screen.queryByRole("dialog")).not.toBeNull();
    fireEvent.mouseDown(screen.getByRole("button", { name: "outside" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("toggles closed from the bell", () => {
    renderMenu([]);
    openMenu();
    fireEvent.click(bell());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("walks rows and the Home footer with the arrow keys, wrapping", () => {
    renderMenu([
      item({ id: "a", reason: "mentioned" }),
      item({ id: "b", reason: "mentioned" }),
    ]);
    const menu = openMenu();
    const buttons = Array.from(menu.querySelectorAll("button[data-dm-menu-row]"));
    expect(buttons.length).toBe(3);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[2]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(buttons[2]);
  });

  it("closes when the workspace changes", () => {
    const { rerenderWs } = renderMenu([item({ id: "a", reason: "mentioned" })]);
    openMenu();
    rerenderWs("ws-b");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("#1188: question rows show the question's first line", () => {
  it("on a waiting question row and on a question update row", () => {
    const qm = (id: string) =>
      marker({ id, type: "question", author: "Dana Whitfield", payload: { prompt: "Ship *Friday*?\nmore" } as never });
    const q = { ...item({ id: "q", reason: "asked", lane: "question" }), marker: qm("m-q") };
    const u = { ...update("u", "answered"), marker: qm("u-u") };
    renderMenu([q, item({ id: "c", reason: "mentioned" })], { updates: [u] });
    const menu = openMenu();
    expect(
      menu.querySelector('[data-dm-notification-row="q.md"] [data-dm-question-line]')?.textContent
    ).toBe("Ship Friday?");
    expect(menu.querySelector('[data-dm-notification-row="c.md"] [data-dm-question-line]')).toBeNull();
    expect(
      menu.querySelector('[data-dm-notification-update-row="u.md"] [data-dm-question-line]')?.textContent
    ).toBe("Ship Friday?");
  });
});
