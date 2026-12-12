// Issue #1648: the workspace listing's `deletedFiles` decoration, as a unit —
// how many questions it asks and how many at once. Who gets which answer is
// the Postgres matrix in test/daemon/document-delete.integration.test.ts.

import { describe, expect, it } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { DELETED_FILES_CONCURRENCY, decorateDeletedFiles } from "../src/routes/workspaces.js";
import type { DaemonDeps } from "../src/types.js";

type CallerCtx = Parameters<typeof decorateDeletedFiles>[1];

function rows(n: number): WorkspaceSummary[] {
  return Array.from({ length: n }, (_, i) => ({ ws: `ws-${i}`, path: `w${i}` }) as WorkspaceSummary);
}

function depsWith(documentDelete: boolean): { deps: DaemonDeps; asked: string[]; maxInFlight: () => number } {
  const asked: string[] = [];
  let inFlight = 0;
  let max = 0;
  const deps = {
    ...(documentDelete ? { documentDelete: true as const } : {}),
    docStores: {
      resolve: async (ws: string, ctx: { deletedList?: true; deletedFilesQuestion?: true }) => {
        expect([ctx.deletedList, ctx.deletedFilesQuestion]).toEqual([true, true]);
        asked.push(ws);
        inFlight += 1;
        max = Math.max(max, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        if (ws === "ws-3") throw new Error("resolver down");
        if (ws === "ws-4") return { ok: false, error: { code: "forbidden" } };
        return { ok: true, value: ws === "ws-1" ? { deletedFiles: "view" } : ws === "ws-2" ? {} : { deletedFiles: "restore" } };
      },
    },
  } as unknown as DaemonDeps;
  return { deps, asked, maxInFlight: () => max };
}

describe("decorateDeletedFiles", () => {
  it("asks exactly once per row, a bounded number at a time, and keeps the list's order", async () => {
    const { deps, asked, maxInFlight } = depsWith(true);
    const list = rows(11);
    const out = await decorateDeletedFiles(deps, {} as CallerCtx, list);
    expect([...asked].sort()).toEqual(list.map((r) => r.ws).sort());
    expect(maxInFlight()).toBeLessThanOrEqual(DELETED_FILES_CONCURRENCY);
    expect(maxInFlight()).toBeGreaterThan(1);
    expect(out.map((r) => r.ws)).toEqual(list.map((r) => r.ws));
    expect(out.slice(0, 6).map((r) => r.deletedFiles)).toEqual(["restore", "view", undefined, undefined, undefined, "restore"]);
    // A row with no answer is the SAME object: no field appears on it.
    expect(out[2]).toBe(list[2]);
    expect(out[3]).toBe(list[3]);
    expect(out[4]).toBe(list[4]);
  });

  it("asks nothing and returns the list itself with the switch off", async () => {
    const { deps, asked } = depsWith(false);
    const list = rows(5);
    expect(await decorateDeletedFiles(deps, {} as CallerCtx, list)).toBe(list);
    expect(asked).toEqual([]);
  });

  it.each([
    ["a registered agent", { apiAgent: { principalId: "p" } }],
    ["a token bound to a personal agent", { apiToken: { agent: { id: "a" } } }],
  ])("asks nothing for %s, as decorateWorkspaceRows skips them", async (_who, ctx) => {
    const { deps, asked } = depsWith(true);
    const list = rows(5);
    expect(await decorateDeletedFiles(deps, ctx as unknown as CallerCtx, list)).toBe(list);
    expect(asked).toEqual([]);
  });
});
