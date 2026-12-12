// A session-only, privacy-limited view of telemetry for an optional support report.
// Never retain tags, even transiently: they can contain opaque workspace IDs.
import { WEB_TELEMETRY_EVENT_NAMES } from "@draftmesh/contracts";

export interface SupportActivity { name: (typeof WEB_TELEMETRY_EVENT_NAMES)[number]; at: string }

const allowed = new Set<string>(WEB_TELEMETRY_EVENT_NAMES);
const recent: SupportActivity[] = [];

export function recordSupportActivity(name: string, at: string): void {
  if (!allowed.has(name) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(at) || !Number.isFinite(Date.parse(at))) return;
  recent.push({ name: name as SupportActivity["name"], at });
  if (recent.length > 12) recent.splice(0, recent.length - 12);
}

export function recentSupportActivity(): SupportActivity[] {
  return recent.map(({ name, at }) => ({ name, at }));
}
