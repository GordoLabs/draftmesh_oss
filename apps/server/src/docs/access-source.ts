/**
 * Issue #1185: where a capped caller's access to one document comes from, and
 * how the doc GET echoes it.
 *
 * Two pure functions, kept apart from the resolver so the wire encoding can be
 * tested without Postgres:
 *   - `accessSourceFor` turns the choke-point's allow decision (its `via` and
 *     the doc-grained grant branch's `grantSource` report) plus an optionally
 *     looked-up group name into the store's advisory `DocAccessSource`.
 *   - `accessSourceHeaders` encodes it as the additive response header pair
 *     `x-dm-access-source` / `x-dm-access-group`.
 *
 * Advisory exactly as `x-dm-capability` is: nothing here authorizes anything,
 * and the headers are absent for owners, tasks and the whole local daemon.
 */
import type { DocAccessSource } from "@draftmesh/engine/docs/doc-store";

/** The six tokens `x-dm-access-source` may carry (the wire contract, D2). */
export type AccessSourceToken =
  | "document"
  | "document-group"
  | "workspace"
  | "workspace-group"
  | "member"
  | "auditor";

export const ACCESS_SOURCE_HEADER = "x-dm-access-source";
export const ACCESS_GROUP_HEADER = "x-dm-access-group";

/** A group name longer than this is truncated before it is encoded. */
export const ACCESS_GROUP_NAME_MAX = 100;

export interface AccessSourceInput {
  via: "owner" | "grant" | "task" | "member" | "auditor";
  /** The choke-point's report of the winning share_grant row; grant branch only. */
  grantSource?: { scope: "document" | "workspace"; groupId: string | null } | undefined;
  /** The winning group's display name, when it was looked up and found. */
  groupName?: string | null | undefined;
}

/**
 * The advisory access source for one authorized resolve, or `undefined` when
 * there is nothing to say: an owner/admin (unrestricted), a task, or a grant
 * allow without a source report (the agent workspace-grained read).
 */
export function accessSourceFor(input: AccessSourceInput): DocAccessSource | undefined {
  switch (input.via) {
    case "grant": {
      const source = input.grantSource;
      if (source === undefined) return undefined;
      return {
        kind: source.scope,
        group: source.groupId === null ? null : { name: input.groupName ?? null },
      };
    }
    case "member":
      return { kind: "member" };
    case "auditor":
      return { kind: "auditor" };
    case "owner":
    case "task":
      return undefined;
  }
}

/**
 * The resolver's half (issue #1185 D4): the access source for one authorized
 * resolve, looking the winning group's display name up ONLY when the caller
 * opted in with `report` (the doc GET, which echoes it; the web's
 * live-authorization recheck is that same GET). Every other resolve —
 * the document-event authorizer inside its
 * locking transaction, MCP/agent reads, the other doc-scoped routes — gets the
 * same source token with no query: a group source then carries a null name.
 * `lookupGroupName` is the caller's own failure-tolerant query.
 */
export async function resolveAccessSource(input: {
  via: AccessSourceInput["via"];
  grantSource?: AccessSourceInput["grantSource"];
  report: boolean;
  lookupGroupName: (groupId: string) => Promise<string | null>;
}): Promise<DocAccessSource | undefined> {
  const groupId = input.via === "grant" ? input.grantSource?.groupId ?? null : null;
  const groupName =
    input.report && groupId !== null ? await input.lookupGroupName(groupId) : null;
  return accessSourceFor({ via: input.via, grantSource: input.grantSource, groupName });
}

/** C0 controls and DEL, plus the C1 range — never sent as a display name. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** The display name to send, or null when it must be dropped. */
function sendableGroupName(name: string | null): string | null {
  if (name === null) return null;
  if (name.trim().length === 0) return null;
  if (CONTROL_CHARS.test(name)) return null;
  if (name.length <= ACCESS_GROUP_NAME_MAX) return name;
  // Truncate to the cap in UTF-16 units, backing off one when the cut would
  // leave a lone high surrogate, which `encodeURIComponent` throws on.
  const cut = name.slice(0, ACCESS_GROUP_NAME_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The response headers for an access source. `x-dm-access-group` is the
 * group's display name `encodeURIComponent`-encoded (so a non-Latin-1 name
 * cannot throw in Node's `setHeader`), sent only for a group source whose name
 * is known, non-blank and free of control characters.
 */
export function accessSourceHeaders(source: DocAccessSource | undefined): Record<string, string> {
  if (source === undefined) return {};
  switch (source.kind) {
    case "member":
      return { [ACCESS_SOURCE_HEADER]: "member" };
    case "auditor":
      return { [ACCESS_SOURCE_HEADER]: "auditor" };
    case "document":
    case "workspace": {
      if (source.group === null) return { [ACCESS_SOURCE_HEADER]: source.kind };
      const token: AccessSourceToken =
        source.kind === "document" ? "document-group" : "workspace-group";
      const name = sendableGroupName(source.group.name);
      let encoded: string | null = null;
      if (name !== null) {
        try {
          encoded = encodeURIComponent(name);
        } catch {
          // A lone surrogate already in the stored name: send the source alone.
          encoded = null;
        }
      }
      return encoded === null
        ? { [ACCESS_SOURCE_HEADER]: token }
        : { [ACCESS_SOURCE_HEADER]: token, [ACCESS_GROUP_HEADER]: encoded };
    }
  }
}
