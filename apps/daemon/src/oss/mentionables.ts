// ---------------------------------------------------------------------------
// GET /v1/workspaces/{ws}/mentionables on the OSS host: the roster the web
// mention / assign / sign-off pickers offer (apps/web `parseMentionables`).
//
// people — the instance's enabled members; agents — its enabled agents, each
// flagged `principalKind: "agent"`. Both come from doc-access `people`, which
// runs the workspace read gate (a workspace the caller may not read is
// not_found, the same answer list_people gives) and skips disabled rows. The
// ids are MetaStore row ids — the ids the front stamps on a member's or an
// agent's markers — so the web's id-keyed dedup folds roster and marker
// participants into one entry. No email ever reaches the wire: the shape has
// no field for one. There are no groups on this host, and the list is never
// partial.
//
// Provider none: only the local owner can ever act in the browser, so the
// roster is just that owner — no other member, and (a deliberate reading of
// "just the local owner") no agents either.
// ---------------------------------------------------------------------------

import type { DocAccessContext, DocResult } from "@draftmesh/engine/docs/doc-store";
import type { MemberRecord } from "@draftmesh/platform/meta/meta-store";
import type { OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import type { MentionablesSeam, MentionablesWire } from "../types.js";

export interface OssMentionablesOptions {
  access: Pick<OssDocAccess, "people">;
  /** Provider none: the local owner. Set → the roster is that owner alone. */
  localOwner?: () => Promise<MemberRecord>;
}

export function createOssMentionables(opts: OssMentionablesOptions): MentionablesSeam {
  return {
    async list(ws: string, ctx: DocAccessContext): Promise<DocResult<MentionablesWire>> {
      const listed = await opts.access.people(ctx, ws, null);
      if (!listed.ok) return listed;
      let rows = listed.value;
      if (opts.localOwner !== undefined) {
        const owner = await opts.localOwner();
        rows = rows.filter((p) => p.kind === "user" && p.principalId === owner.id);
      }
      return {
        ok: true,
        value: {
          // Names are untrusted data: returned as fields, never interpolated.
          people: rows
            .filter((p) => p.kind === "user")
            .map((p) => ({ name: p.name, principalId: p.principalId, principalKind: "user" as const })),
          groups: [],
          agents: rows
            .filter((p) => p.kind === "agent")
            .map((p) => ({ name: p.name, principalId: p.principalId, principalKind: "agent" as const })),
          partial: false,
        },
      };
    },
  };
}
