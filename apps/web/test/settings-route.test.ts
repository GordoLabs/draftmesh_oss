// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  readSettingsRoute,
  SETTINGS_ROUTE_EVENT,
  SETTINGS_SECTION_IDS,
  useSettingsRoute,
  writeSettingsRoute,
} from "../src/settings/settings-route";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("readSettingsRoute", () => {
  it("lists the sections in order", () => {
    expect(SETTINGS_SECTION_IDS).toEqual(["members", "agents", "policy", "storage"]);
  });
  it("absent gives null", () => {
    expect(readSettingsRoute("?ws=a")).toBeNull();
    expect(readSettingsRoute("")).toBeNull();
  });
  it("a known section gives itself", () => {
    expect(readSettingsRoute("?settings=agents")).toBe("agents");
    expect(readSettingsRoute("?settings=storage&ws=a")).toBe("storage");
  });
  it("unknown or empty gives members", () => {
    expect(readSettingsRoute("?settings=bogus")).toBe("members");
    expect(readSettingsRoute("?settings=")).toBe("members");
  });
  it("defaults to window.location.search", () => {
    window.history.replaceState(null, "", "/?settings=policy");
    expect(readSettingsRoute()).toBe("policy");
  });
});

describe("writeSettingsRoute", () => {
  it("preserves other params and the hash", () => {
    window.history.replaceState(null, "", "/?ws=a&doc=b#h");
    writeSettingsRoute("agents");
    expect(window.location.search).toBe("?ws=a&doc=b&settings=agents");
    expect(window.location.hash).toBe("#h");
    writeSettingsRoute(null);
    expect(window.location.search).toBe("?ws=a&doc=b");
    expect(window.location.hash).toBe("#h");
  });
  it("fires the route event", () => {
    const seen = vi.fn();
    window.addEventListener(SETTINGS_ROUTE_EVENT, seen);
    writeSettingsRoute("members");
    window.removeEventListener(SETTINGS_ROUTE_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });
  it("pushes by default and replaces when asked, carrying history.state", () => {
    window.history.replaceState({ keep: 1 }, "", "/");
    const push = vi.spyOn(window.history, "pushState");
    const replace = vi.spyOn(window.history, "replaceState");
    writeSettingsRoute("policy");
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]![0]).toEqual({ keep: 1 });
    expect(replace).not.toHaveBeenCalled();
    writeSettingsRoute("storage", true);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(readSettingsRoute()).toBe("storage");
  });
});

describe("useSettingsRoute", () => {
  it("updates on write and on popstate", () => {
    const { result } = renderHook(() => useSettingsRoute());
    expect(result.current).toBeNull();
    act(() => writeSettingsRoute("agents"));
    expect(result.current).toBe("agents");
    act(() => {
      // A back navigation changes the URL without our event.
      window.history.replaceState(null, "", "/?settings=storage");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(result.current).toBe("storage");
    act(() => writeSettingsRoute(null));
    expect(result.current).toBeNull();
  });
});
