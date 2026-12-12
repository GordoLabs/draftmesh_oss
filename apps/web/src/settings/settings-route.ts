import { useSyncExternalStore } from "react";

/**
 * The Settings destination lives in the address bar as `?settings=<section>`,
 * so a reload, the back button and a pasted link all reopen the same section.
 * Modelled on the retired admin-console route (`readAdminRoute` and friends).
 */
export type SettingsSectionId = "members" | "agents" | "policy" | "storage";

export const SETTINGS_SECTION_IDS: readonly SettingsSectionId[] = ["members", "agents", "policy", "storage"];

export const SETTINGS_ROUTE_EVENT = "dm-settings-route";

const SETTINGS_PARAM = "settings";

function isSectionId(value: string): value is SettingsSectionId {
  return (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}

/** ?settings=<id>. Absent → null. Present but unknown or empty → "members". */
export function readSettingsRoute(search?: string): SettingsSectionId | null {
  const raw = search ?? (typeof window === "undefined" ? "" : window.location.search);
  const value = new URLSearchParams(raw).get(SETTINGS_PARAM);
  if (value === null) return null;
  return isSectionId(value) ? value : "members";
}

/**
 * Sets or removes ?settings= and keeps every other param and the hash, then
 * dispatches SETTINGS_ROUTE_EVENT on window.
 *
 * Only OPENING Settings (closed → a section) pushes a history entry, so one
 * browser Back leaves Settings. Closing and switching sections replace the
 * current entry: a pushed close would make Back reopen Settings, and pushed
 * section switches would make Back walk the sections. `replace` forces a
 * replace for an open too.
 */
export function writeSettingsRoute(section: SettingsSectionId | null, replace = false): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  const opening = section !== null && readSettingsRoute(url.search) === null;
  if (section === null) url.searchParams.delete(SETTINGS_PARAM);
  else url.searchParams.set(SETTINGS_PARAM, section);
  window.history[replace || !opening ? "replaceState" : "pushState"](window.history.state, "", url.toString());
  window.dispatchEvent(new Event(SETTINGS_ROUTE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(SETTINGS_ROUTE_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(SETTINGS_ROUTE_EVENT, onChange);
  };
}

// The snapshot is a string (or null), so equal reads compare equal and
// useSyncExternalStore never loops.
const getSnapshot = (): SettingsSectionId | null => readSettingsRoute();
const getServerSnapshot = (): SettingsSectionId | null => null;

/** Re-reads on popstate and on SETTINGS_ROUTE_EVENT. */
export function useSettingsRoute(): SettingsSectionId | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
